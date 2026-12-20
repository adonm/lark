package edge

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lark/internal/audio"
	proto "lark/internal/proto"
)

// streamFakeTTS emits pre-baked 24 kHz chunks through the streaming API. gate,
// when non-nil, holds back every chunk after the first so a test can observe
// that audio left the edge before synthesis finished.
type streamFakeTTS struct {
	chunk   []float32
	chunks  int
	gate    chan struct{}
	delay   time.Duration
	emits   atomic.Int32
	batch   atomic.Bool
	finish  atomic.Bool
	started chan struct{}
}

func newStreamFakeTTS(chunks int, samples int) *streamFakeTTS {
	chunk := make([]float32, samples)
	for i := range chunk {
		chunk[i] = float32(0.3 * float64(1+i%7) / 7)
	}
	return &streamFakeTTS{chunk: chunk, chunks: chunks}
}

func (f *streamFakeTTS) SampleRate() int { return audio.ConsoleTTSRate }

func (f *streamFakeTTS) Generate(context.Context, string, audio.Voice) ([]float32, int, error) {
	f.batch.Store(true)
	raw := make([]float32, 0, len(f.chunk)*f.chunks)
	for range f.chunks {
		raw = append(raw, f.chunk...)
	}
	return raw, audio.ConsoleTTSRate, nil
}

func (f *streamFakeTTS) GenerateStream(ctx context.Context, _ string, _ audio.Voice, emit func([]float32) bool) (int, bool, error) {
	for i := 0; i < f.chunks; i++ {
		if ctx.Err() != nil {
			return audio.ConsoleTTSRate, f.emits.Load() > 0, ctx.Err()
		}
		f.emits.Add(1)
		if !emit(f.chunk) {
			return audio.ConsoleTTSRate, true, nil
		}
		if i == 0 && f.started != nil {
			close(f.started)
		}
		if i == 0 && f.gate != nil {
			select {
			case <-f.gate:
			case <-ctx.Done():
				return audio.ConsoleTTSRate, true, ctx.Err()
			case <-time.After(5 * time.Second):
				return audio.ConsoleTTSRate, true, nil
			}
		}
		if f.delay > 0 {
			timer := time.NewTimer(f.delay)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return audio.ConsoleTTSRate, true, ctx.Err()
			}
		}
	}
	f.finish.Store(true)
	return audio.ConsoleTTSRate, true, nil
}

func (f *streamFakeTTS) Close() {}

type streamTerminal struct {
	t   *Terminal
	s   *ttsStream
	nc  *nativeConn
	got []byte
}

func newStreamTerminal(synth Synthesizer) *streamTerminal {
	e := &Edge{models: &Models{tts: synth}, done: make(chan struct{})}
	t := &Terminal{
		deps:  terminalDeps{e: e},
		cache: newClipCache(4 << 20),
	}
	t.life.done = make(chan struct{})
	t.life.events = make(chan termEvent, 8)
	nc := &nativeConn{pcmOut: make(chan outMsg, 256)}
	t.conn.native.Store(nc)
	s := newTTSStream(t, 1, audio.ByID(audio.DefaultVoice))
	return &streamTerminal{t: t, s: s, nc: nc}
}

func (st *streamTerminal) nextPCM(t *testing.T, timeout time.Duration) []byte {
	t.Helper()
	select {
	case msg := <-st.nc.pcmOut:
		if msg.msgType != proto.MsgTTSPCM {
			t.Fatalf("message type = %d, want TTS PCM", msg.msgType)
		}
		return msg.payload
	case <-time.After(timeout):
		t.Fatal("timed out waiting for streamed PCM")
	}
	return nil
}

// The first chunk must leave the edge while the synthesizer is still blocked
// on a later chunk. A batch-only path would emit nothing until it returned.
func TestTTSStreamForwardsFirstChunkBeforeSynthesisEnds(t *testing.T) {
	fake := newStreamFakeTTS(3, 7200) // 300 ms per chunk at 24 kHz
	fake.gate = make(chan struct{})
	fake.started = make(chan struct{})
	st := newStreamTerminal(fake)
	go st.s.run()
	st.s.push("stream this long sentence")

	select {
	case <-fake.started:
	case <-time.After(2 * time.Second):
		t.Fatal("synthesizer never started")
	}
	first := st.nextPCM(t, 2*time.Second)
	if len(first) == 0 {
		t.Fatal("first PCM frame is empty")
	}
	select {
	case <-fake.gate:
	default:
	}
	// Synthesis is still gated, so this frame can only have come from the
	// first callback rather than a whole-utterance batch.
	if fake.finish.Load() {
		t.Fatal("synthesizer finished before the first chunk was observed")
	}

	fake.gate <- struct{}{}
	st.s.endInput()
	<-st.s.done
	all := append([]byte(nil), first...)
	for {
		select {
		case msg := <-st.nc.pcmOut:
			all = append(all, msg.payload...)
			continue
		default:
		}
		break
	}

	var raw []float32
	for range fake.chunks {
		raw = append(raw, fake.chunk...)
	}
	want, err := audio.SynthPCM(raw, audio.ConsoleTTSRate)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(all, want) {
		t.Fatalf("streamed PCM differs from batch synthesis: got %d bytes, want %d", len(all), len(want))
	}
}

func TestTTSStreamCancelStopsSynthesisMidStream(t *testing.T) {
	fake := newStreamFakeTTS(40, 7200)
	fake.delay = 20 * time.Millisecond
	st := newStreamTerminal(fake)
	go st.s.run()
	st.s.push("a long sentence that should be cut short")

	if got := st.nextPCM(t, 2*time.Second); len(got) == 0 {
		t.Fatal("first PCM frame is empty")
	}
	st.s.cancel()
	select {
	case <-st.s.done:
	case <-time.After(2 * time.Second):
		t.Fatal("stream did not stop after cancel")
	}
	if fake.batch.Load() {
		t.Fatal("cancel fell back to full synthesis")
	}
	if n := fake.emits.Load(); n >= int32(fake.chunks) {
		t.Fatalf("synthesizer produced all %d chunks after cancel", n)
	}
}

func TestTTSStreamFallsBackWhenProgressUnavailable(t *testing.T) {
	fake := noProgressTTS{}
	st := newStreamTerminal(&fake)
	go st.s.run()
	st.s.push("fallback")
	st.s.endInput()
	<-st.s.done

	var got []byte
	for {
		select {
		case msg := <-st.nc.pcmOut:
			got = append(got, msg.payload...)
			continue
		default:
		}
		break
	}
	if !fake.batch.Load() {
		t.Fatal("batch Generate was not used after streaming failed")
	}
	if len(got) == 0 {
		t.Fatal("fallback produced no PCM")
	}
}

// noProgressTTS reports that streaming is unavailable and tracks the batch call.
type noProgressTTS struct{ batch atomic.Bool }

func (f *noProgressTTS) SampleRate() int { return audio.ConsoleTTSRate }

func (f *noProgressTTS) Generate(context.Context, string, audio.Voice) ([]float32, int, error) {
	f.batch.Store(true)
	raw := make([]float32, 4800)
	for i := range raw {
		raw[i] = 0.25
	}
	return raw, audio.ConsoleTTSRate, nil
}

func (f *noProgressTTS) GenerateStream(context.Context, string, audio.Voice, func([]float32) bool) (int, bool, error) {
	return 0, false, nil
}

func (f *noProgressTTS) Close() {}

func TestTTSStreamConcurrentCancelIsRaceFree(t *testing.T) {
	fake := newStreamFakeTTS(200, 4096)
	fake.delay = time.Millisecond
	st := newStreamTerminal(fake)
	go st.s.run()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 200; i++ {
			st.s.push("chunk")
		}
		st.s.endInput()
	}()
	time.Sleep(time.Duration(1+time.Now().UnixNano()%5) * time.Millisecond)
	st.s.cancel()
	select {
	case <-st.s.done:
	case <-time.After(2 * time.Second):
		t.Fatal("stream did not stop")
	}
	wg.Wait()
}

// orderTTS records synthesis order and emits a short clip per text.
type orderTTS struct {
	mu    sync.Mutex
	texts []string
}

func (f *orderTTS) Generate(_ context.Context, text string, _ audio.Voice) ([]float32, int, error) {
	f.mu.Lock()
	f.texts = append(f.texts, text)
	f.mu.Unlock()
	return []float32{0.1, 0.1, 0.1, 0.1}, audio.SampleRate, nil
}

func (f *orderTTS) Close() {}

func (f *orderTTS) seen() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.texts...)
}

// A reply buffered behind a tune/metronome may exceed the old 64-item channel
// while nothing drains it. Chunks must queue without blocking the actor and
// drain in order once the stream starts.
func TestTTSStreamDeferredChunksQueueWithoutBlocking(t *testing.T) {
	fake := &orderTTS{}
	st := newStreamTerminal(fake)
	const chunks = 300
	// Room for every deferred utterance's PCM so this test isolates the text
	// queue from the writer's backpressure.
	st.nc.pcmOut = make(chan outMsg, chunks+16)

	pushed := make(chan struct{})
	go func() {
		defer close(pushed)
		for i := 0; i < chunks; i++ {
			st.s.push(fmt.Sprintf("chunk %d", i))
		}
		st.s.endInput()
	}()
	select {
	case <-pushed:
	case <-time.After(2 * time.Second):
		t.Fatal("push blocked before the deferred stream started")
	}

	drained := make(chan int, 1)
	go func() {
		n := 0
		for {
			select {
			case msg := <-st.nc.pcmOut:
				n += len(msg.payload)
			case <-time.After(100 * time.Millisecond):
				drained <- n
				return
			}
		}
	}()
	go st.s.run()
	select {
	case <-st.s.done:
	case <-time.After(5 * time.Second):
		t.Fatal("deferred stream did not finish")
	}

	got := fake.seen()
	if len(got) != chunks {
		t.Fatalf("synthesized %d chunks, want %d", len(got), chunks)
	}
	for i, text := range got {
		if want := fmt.Sprintf("chunk %d", i); text != want {
			t.Fatalf("chunk %d synthesized %q, want %q", i, text, want)
		}
	}
	if n := <-drained; n == 0 {
		t.Fatal("deferred stream produced no PCM")
	}
}

// Cancelling before promotion must drop the reply before any synthesis runs.
func TestTTSStreamCancelledBeforeStartNeverSynthesizes(t *testing.T) {
	fake := &orderTTS{}
	st := newStreamTerminal(fake)
	st.s.push("a reply that was cancelled")
	st.s.endInput()
	st.s.cancel()

	go st.s.run()
	select {
	case <-st.s.done:
	case <-time.After(2 * time.Second):
		t.Fatal("cancelled stream did not stop")
	}
	if got := fake.seen(); len(got) != 0 {
		t.Fatalf("cancelled reply was synthesized: %v", got)
	}
	select {
	case msg := <-st.nc.pcmOut:
		t.Fatalf("cancelled reply sent PCM: %v", msg)
	default:
	}
}

func TestTTSStreamPacesLongSpeechWithoutExceedingLead(t *testing.T) {
	// 8 chunks × 100 ms at 24 kHz = 800 ms of speech with a 150 ms max lead.
	fake := newStreamFakeTTS(8, 2400)
	st := newStreamTerminal(fake)
	st.s.maxLead = 150 * time.Millisecond

	t0 := time.Now()
	go st.s.run()
	st.s.push("a long reply that must pace to stay inside the board ring buffer")
	st.s.endInput()

	select {
	case <-st.s.done:
	case <-time.After(3 * time.Second):
		t.Fatal("paced stream did not finish")
	}
	elapsed := time.Since(t0)
	// First ~150 ms prefills immediately; the remaining ~650 ms must pace.
	if elapsed < 450*time.Millisecond {
		t.Fatalf("stream finished in %s, expected pacing >= 450ms", elapsed)
	}
	var got int
	for {
		select {
		case msg := <-st.nc.pcmOut:
			got += len(msg.payload)
			continue
		default:
		}
		break
	}
	// 800 ms at 16 kHz s16le = 25,600 bytes.
	if got < 24000 {
		t.Fatalf("paced stream emitted %d bytes, want ~25600", got)
	}
}

func TestTTSStreamCancelUnblocksPacingImmediately(t *testing.T) {
	// 20 chunks × 500 ms at 24 kHz = 10 s of speech with a tiny 100 ms max lead.
	fake := newStreamFakeTTS(20, 12000)
	st := newStreamTerminal(fake)
	st.s.maxLead = 100 * time.Millisecond
	go st.s.run()
	st.s.push("very long story that gets cancelled mid-pace")

	if got := st.nextPCM(t, 2*time.Second); len(got) == 0 {
		t.Fatal("first PCM frame is empty")
	}
	t0 := time.Now()
	st.s.cancel()
	select {
	case <-st.s.done:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("cancel did not unblock pacing promptly")
	}
	if d := time.Since(t0); d > 250*time.Millisecond {
		t.Fatalf("cancel took %s while pacing", d)
	}
}

func TestPendingEndDeliveredInOrderWhenPCMQueueFull(t *testing.T) {
	nc := &nativeConn{
		pcmOut:    make(chan outMsg, 2),
		endNotify: make(chan struct{}, 1),
	}
	nc.pcmOut <- outMsg{msgType: proto.MsgTTSPCM, payload: []byte{1, 2}}
	nc.pcmOut <- outMsg{msgType: proto.MsgTTSPCM, payload: []byte{3, 4}}

	endPayload := proto.ProtoTTSCtrl{Op: proto.TtsOpEnd, AudioID: 99}.Encode()
	if !nc.enqueueOrderedEnd(proto.MsgTTSCtrl, endPayload) {
		t.Fatal("enqueueOrderedEnd returned false on open connection")
	}

	m1, _, ok1 := nc.nextMsg()
	m2, _, ok2 := nc.nextMsg()
	m3, _, ok3 := nc.nextMsg()
	if !ok1 || !ok2 || !ok3 {
		t.Fatalf("nextMsg ok = (%v, %v, %v), want all true", ok1, ok2, ok3)
	}
	if m1.msgType != proto.MsgTTSPCM || m2.msgType != proto.MsgTTSPCM {
		t.Fatalf("first two messages were (%d, %d), want MsgTTSPCM", m1.msgType, m2.msgType)
	}
	if m3.msgType != proto.MsgTTSCtrl || !bytes.Equal(m3.payload, endPayload) {
		t.Fatalf("third message = (%d, %x), want TtsOpEnd", m3.msgType, m3.payload)
	}
	if _, _, ok4 := nc.nextMsg(); ok4 {
		t.Fatal("unexpected fourth message after pendingEnd drained")
	}
}

// TestTTSStreamConsole24kStreamsAndCancelsHTTP verifies real ConsoleTTS
// integration with ttsStream: 24 kHz HTTP PCM streams immediately to 16 kHz
// wire packets, and cancel() aborts the in-flight HTTP request promptly.
func TestTTSStreamConsole24kStreamsAndCancelsHTTP(t *testing.T) {
	t.Setenv("OPENCODE_API_KEY", "test-key")
	// 600 ms of 24 kHz s16le PCM exceeds the 500 ms cloud prefill threshold so
	// the first chunk flushes while the server is still streaming.
	chunkPCM := make([]byte, audio.ConsoleTTSRate*6/10*2)
	for i := 0; i < len(chunkPCM); i += 2 {
		binary.LittleEndian.PutUint16(chunkPCM[i:], uint16(int16(6000)))
	}
	aborted := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/pcm")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		_, _ = w.Write(chunkPCM)
		if fl != nil {
			fl.Flush()
		}
		<-r.Context().Done()
		close(aborted)
	}))
	defer srv.Close()

	auth := audio.NewConsoleAuth(audio.ConsoleAuthConfig{BaseURL: srv.URL})
	tts := audio.NewConsoleTTS(auth, audio.ConsoleTTSConfig{})
	defer tts.Close()

	st := newStreamTerminal(tts)
	go st.s.run()
	st.s.push("hello console streaming")

	first := st.nextPCM(t, 2*time.Second)
	if len(first) == 0 {
		t.Fatal("expected streamed PCM packet from ConsoleTTS")
	}
	st.s.cancel()
	select {
	case <-aborted:
	case <-time.After(2 * time.Second):
		t.Fatal("cancel did not abort in-flight ConsoleTTS HTTP request")
	}
	select {
	case <-st.s.done:
	case <-time.After(2 * time.Second):
		t.Fatal("ttsStream did not exit after cancel")
	}
}

type prefetchFakeTTS struct {
	mu       sync.Mutex
	calls    []string
	gate1    chan struct{}
	started2 chan struct{}
}

func (f *prefetchFakeTTS) SampleRate() int { return audio.ConsoleTTSRate }

func (f *prefetchFakeTTS) Generate(context.Context, string, audio.Voice) ([]float32, int, error) {
	return nil, 0, nil
}

func (f *prefetchFakeTTS) GenerateStream(ctx context.Context, text string, _ audio.Voice, emit func([]float32) bool) (int, bool, error) {
	f.mu.Lock()
	f.calls = append(f.calls, text)
	f.mu.Unlock()

	isFirst := text == "First sentence."
	val := float32(0.4)
	if isFirst {
		val = 0.2
	}
	chunk := make([]float32, 7200)
	for i := range chunk {
		chunk[i] = val
	}
	if !emit(chunk) {
		return audio.ConsoleTTSRate, true, nil
	}
	if isFirst {
		select {
		case <-f.gate1:
		case <-ctx.Done():
			return audio.ConsoleTTSRate, true, ctx.Err()
		}
	} else {
		close(f.started2)
	}
	return audio.ConsoleTTSRate, true, nil
}

func (f *prefetchFakeTTS) Close() {}

// TestTTSStreamPrefetchesNextSentenceWhileFirstStreams verifies 1-ahead
// pipelining: sentence 2 starts synthesizing while sentence 1 is still open,
// and PCM leaves the edge in strict [sentence 1, sentence 2] order.
func TestTTSStreamPrefetchesNextSentenceWhileFirstStreams(t *testing.T) {
	fake := &prefetchFakeTTS{
		gate1:    make(chan struct{}),
		started2: make(chan struct{}),
	}
	st := newStreamTerminal(fake)
	go st.s.run()
	st.s.push("First sentence.")
	st.s.push("Second sentence.")
	st.s.endInput()

	select {
	case <-fake.started2:
	case <-time.After(2 * time.Second):
		t.Fatal("second sentence did not start prefetching while first was still streaming")
	}
	close(fake.gate1)
	select {
	case <-st.s.done:
	case <-time.After(2 * time.Second):
		t.Fatal("stream did not finish")
	}
	var all []byte
	for {
		select {
		case msg := <-st.nc.pcmOut:
			all = append(all, msg.payload...)
		default:
			goto done
		}
	}
done:
	if len(all) < 16000 {
		t.Fatalf("expected both sentences of PCM, got %d bytes", len(all))
	}
	// First sample belongs to sentence 1 (~0.2), last sample to sentence 2 (~0.4).
	firstSample := int16(binary.LittleEndian.Uint16(all[100:102]))
	lastSample := int16(binary.LittleEndian.Uint16(all[len(all)-102 : len(all)-100]))
	if lastSample <= firstSample {
		t.Fatalf("PCM out of order: first=%d last=%d", firstSample, lastSample)
	}
}
