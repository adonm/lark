package edge

import (
	"bytes"
	"container/list"
	"context"
	"sync"
	"time"

	"lark/internal/audio"
	proto "lark/internal/proto"
)

const (
	pcmPacket      = 4 << 10
	ttsPrefill     = 250 * time.Millisecond
	ttsPrefillByte = sampleRate * 2 * int(ttsPrefill) / int(time.Second)
	// Cloud HTTPS synthesis (Console Grok TTS) can pause ~300 ms mid-stream;
	// buffering 500 ms before starting ESP32 playback absorbs cloud and Wi-Fi jitter.
	cloudTTSPrefill     = 500 * time.Millisecond
	cloudTTSPrefillByte = sampleRate * 2 * int(cloudTTSPrefill) / int(time.Second)
	// Keep at most 6 s of synthesized PCM ahead of real-time playback so the
	// firmware's 12 s ring buffer (TTS_BUFFER_MS) always has headroom and never
	// drops packets on long replies, while replies <= 6 s still stream unthrottled.
	ttsMaxLead = 6 * time.Second
)

// clipCache is a bounded LRU of synthesized PCM keyed by voice and text.
// Pinned entries (fillers, openers, previews) are never evicted.
type clipCache struct {
	mu    sync.Mutex
	max   int
	size  int
	order *list.List
	items map[string]*list.Element
}

type clipEntry struct {
	key    string
	pcm    []byte
	pinned bool
}

func newClipCache(max int) *clipCache {
	return &clipCache{max: max, order: list.New(), items: make(map[string]*list.Element)}
}

func (c *clipCache) Get(key string) ([]byte, bool) {
	if c == nil {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	el := c.items[key]
	if el == nil {
		return nil, false
	}
	c.order.MoveToFront(el)
	return el.Value.(*clipEntry).pcm, true
}

func (c *clipCache) Put(key string, pcm []byte, pinned bool) {
	if c == nil || len(pcm) == 0 || len(pcm) > c.max {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el := c.items[key]; el != nil {
		e := el.Value.(*clipEntry)
		c.size += len(pcm) - len(e.pcm)
		e.pcm, e.pinned = pcm, e.pinned || pinned
		c.order.MoveToFront(el)
	} else {
		el = c.order.PushFront(&clipEntry{key: key, pcm: pcm, pinned: pinned})
		c.items[key] = el
		c.size += len(pcm)
	}
	for c.size > c.max {
		victim := c.oldestUnpinned()
		if victim == nil {
			break
		}
		c.remove(victim)
	}
}

func (c *clipCache) oldestUnpinned() *list.Element {
	for el := c.order.Back(); el != nil; el = el.Prev() {
		if !el.Value.(*clipEntry).pinned {
			return el
		}
	}
	return nil
}

func (c *clipCache) remove(el *list.Element) {
	e := el.Value.(*clipEntry)
	delete(c.items, e.key)
	c.size -= len(e.pcm)
	c.order.Remove(el)
}

func clipKey(voice, text string) string { return voice + "\x00" + text }

// ttsStream is one playback. Chunks arrive from the brain; a single goroutine
// synthesizes, caches and queues PCM in order.
//
// The text queue is a plain actor-owned slice rather than a channel: a reply
// may be installed while a tune/metronome owns the playback channel, and the
// actor must never block on speech that has nowhere to go yet.
type ttsStream struct {
	t       *Terminal
	id      uint64
	voice   audio.Voice
	pin     bool
	maxLead time.Duration
	ctx     context.Context
	stop    context.CancelFunc
	done    chan struct{}

	mu      sync.Mutex
	texts   []string
	ended   bool
	notify  chan struct{}
	started bool // actor-owned: TtsOpStart has been sent and run launched
}

func newTTSStream(t *Terminal, id uint64, voice audio.Voice) *ttsStream {
	ctx, cancel := context.WithCancel(context.Background())
	return &ttsStream{
		t: t, id: id, voice: voice, maxLead: ttsMaxLead,
		ctx: ctx, stop: cancel, done: make(chan struct{}),
		notify: make(chan struct{}, 1),
	}
}

// ttsPacer caps how far synthesized PCM can run ahead of real-time speaker
// playback. Gaps between LLM sentences advance playUntil to now so idle pauses
// never accumulate burst credit that would overflow the board's ring buffer.
type ttsPacer struct {
	maxLead   time.Duration
	playUntil time.Time
	now       func() time.Time
	sleep     func(context.Context, time.Duration) bool
}

func (p *ttsPacer) clock() time.Time {
	if p.now != nil {
		return p.now()
	}
	return time.Now()
}

func (p *ttsPacer) pause(ctx context.Context, d time.Duration) bool {
	if p.sleep != nil {
		return p.sleep(ctx, d)
	}
	timer := time.NewTimer(d)
	select {
	case <-ctx.Done():
		timer.Stop()
		return false
	case <-timer.C:
		return true
	}
}

func (p *ttsPacer) wait(ctx context.Context, bytes int) bool {
	if p.maxLead <= 0 || bytes <= 0 {
		return true
	}
	now := p.clock()
	if p.playUntil.Before(now) {
		p.playUntil = now
	}
	if d := p.playUntil.Sub(now) - p.maxLead; d > 0 {
		if !p.pause(ctx, d) {
			return false
		}
		now = p.clock()
		if p.playUntil.Before(now) {
			p.playUntil = now
		}
	}
	p.playUntil = p.playUntil.Add(time.Duration(bytes/2) * time.Second / sampleRate)
	return true
}

func (s *ttsStream) push(text string) {
	if text == "" || s.ctx.Err() != nil {
		return
	}
	select {
	case <-s.done:
		return
	default:
	}
	s.mu.Lock()
	s.texts = append(s.texts, text)
	s.mu.Unlock()
	s.wake()
}

func (s *ttsStream) endInput() {
	s.mu.Lock()
	s.ended = true
	s.mu.Unlock()
	s.wake()
}

// take returns the next queued text, or reports that input closed with nothing
// left. The run loop drains texts before honouring the end marker.
func (s *ttsStream) take() (text string, ended bool, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.texts) > 0 {
		text = s.texts[0]
		s.texts[0] = ""
		s.texts = s.texts[1:]
		return text, false, true
	}
	return "", s.ended, s.ended
}

func (s *ttsStream) wake() {
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

func (s *ttsStream) cancel() { s.stop() }

func (s *ttsStream) prefillBytes() int {
	if _, ok := s.t.deps.e.models.synthesizer().(*audio.ConsoleTTS); ok {
		return cloudTTSPrefillByte
	}
	return ttsPrefillByte
}

func (s *ttsStream) run() {
	completed := false
	defer func() {
		close(s.done)
		if !completed {
			s.t.event(evTTSStreamDone, func(ev *termEvent) {
				ev.tts = s
				ev.aborted = true
			})
		}
	}()
	prefillBytes := s.prefillBytes()
	pending := make([]byte, 0, prefillBytes+2*pcmPacket)
	pacer := ttsPacer{maxLead: s.maxLead}
	sent := false
	flush := func() bool {
		for len(pending) > 0 {
			n := min(pcmPacket, len(pending))
			if !pacer.wait(s.ctx, n) {
				s.stop()
				return false
			}
			chunk := bytes.Clone(pending[:n])
			if !s.t.pcmBlocking(s.ctx, chunk) {
				s.stop()
				return false
			}
			sent = true
			pending = pending[n:]
		}
		pending = pending[:0]
		return true
	}
	// send buffers until the prefill threshold is reached, then forwards every
	// later chunk immediately so streamed synthesis keeps the queue fed.
	send := func(pcm []byte) bool {
		if len(pcm) == 0 {
			return true
		}
		if s.ctx.Err() != nil {
			return false
		}
		pending = append(pending, pcm...)
		if sent || len(pending) >= prefillBytes {
			return flush()
		}
		return true
	}

	// Pipeline 1-ahead prefetch for streaming synthesizers (Console Grok TTS)
	// so the next sentence's HTTPS TTFB overlaps with the current sentence
	// playing on the board, eliminating inter-sentence underruns.
	if _, ok := s.t.deps.e.models.synthesizer().(streamingSynthesizer); ok {
		type synthJob struct {
			chunks chan []byte
		}
		jobs := make(chan *synthJob, 1)
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer close(jobs)
			for {
				if s.ctx.Err() != nil {
					return
				}
				select {
				case <-s.ctx.Done():
					return
				case <-s.notify:
				}
				for {
					text, ended, ok := s.take()
					if !ok {
						break
					}
					if ended {
						return
					}
					job := &synthJob{chunks: make(chan []byte, 64)}
					select {
					case jobs <- job:
					case <-s.ctx.Done():
						return
					}
					wg.Add(1)
					go func(txt string, out chan []byte) {
						defer wg.Done()
						defer close(out)
						var localScratch []float32
						s.synthesize(&localScratch, txt, func(pcm []byte) bool {
							if len(pcm) == 0 {
								return true
							}
							cp := bytes.Clone(pcm)
							select {
							case out <- cp:
								return true
							case <-s.ctx.Done():
								return false
							}
						})
					}(text, job.chunks)
				}
			}
		}()
		defer wg.Wait()
		for job := range jobs {
			for chunk := range job.chunks {
				if !send(chunk) {
					s.stop()
					return
				}
			}
			if s.ctx.Err() != nil {
				return
			}
		}
		if s.ctx.Err() != nil {
			return
		}
		if !flush() {
			return
		}
		completed = true
		s.t.event(evTTSStreamDone, func(ev *termEvent) { ev.tts = s })
		return
	}

	var scratch []float32
	synth := func(text string) bool {
		if s.ctx.Err() != nil {
			return false
		}
		s.synthesize(&scratch, text, send)
		return s.ctx.Err() == nil
	}
	for {
		if s.ctx.Err() != nil {
			return
		}
		select {
		case <-s.ctx.Done():
			return
		case <-s.notify:
		}
		for {
			text, ended, ok := s.take()
			if !ok {
				break
			}
			if ended {
				if !flush() {
					return
				}
				completed = true
				s.t.event(evTTSStreamDone, func(ev *termEvent) { ev.tts = s })
				return
			}
			if !synth(text) {
				return
			}
		}
	}
}

// streamingSynthesizer optionally delivers synthesized samples before the
// whole utterance is finished. Console Grok TTS implements it; injected test
// backends that only implement Generate take the batch path.
type streamingSynthesizer interface {
	SampleRate() int
	GenerateStream(ctx context.Context, text string, voice audio.Voice, emit func([]float32) bool) (int, bool, error)
}

// synthesize emits PCM as it arrives and returns the full clip for the cache.
// emit must not retain its slice; the streaming path reuses the buffer.
func (s *ttsStream) synthesize(scratch *[]float32, text string, emit func([]byte) bool) []byte {
	key := clipKey(s.voice.ID, text)
	if pcm, ok := s.t.cache.Get(key); ok {
		if len(pcm) > 0 && !emit(pcm) {
			return nil
		}
		return pcm
	}
	tts := s.t.deps.e.models.synthesizer()
	if tts == nil {
		return nil
	}
	var buf, all []byte
	if streamer, ok := tts.(streamingSynthesizer); ok {
		inRate := streamer.SampleRate()
		if inRate < audio.SampleRate {
			inRate = audio.SampleRate
		}
		resampler := audio.NewResampler(inRate)
		rate, streamed, err := streamer.GenerateStream(s.ctx, text, s.voice, func(raw []float32) bool {
			buf = resampler.Push(buf[:0], raw)
			if len(buf) == 0 {
				return true
			}
			all = append(all, buf...)
			return emit(buf)
		})
		if err != nil {
			if s.ctx.Err() == nil {
				s.t.logf("tts: synthesis failed (voice=%s): %v", s.voice.ID, err)
			}
			return nil
		}
		if streamed {
			if s.ctx.Err() != nil {
				return nil
			}
			buf = resampler.Flush(buf[:0])
			if len(buf) > 0 {
				all = append(all, buf...)
				if !emit(buf) {
					return nil
				}
			}
			if rate != inRate || len(all) == 0 {
				return nil
			}
			s.t.cache.Put(key, all, s.pin)
			return all
		}
		if s.ctx.Err() != nil {
			return nil
		}
	}
	raw, rate, err := tts.Generate(s.ctx, text, s.voice)
	if err != nil {
		if s.ctx.Err() == nil {
			s.t.logf("tts: synthesis failed (voice=%s): %v", s.voice.ID, err)
		}
		return nil
	}
	if len(raw) == 0 {
		return nil
	}
	pcm, next, err := audio.SynthPCMWithScratch(raw, rate, *scratch)
	*scratch = next
	if err != nil {
		return nil
	}
	s.t.cache.Put(key, pcm, s.pin)
	if !emit(pcm) {
		return nil
	}
	return pcm
}

// startTTS puts one speech stream on the wire and launches its run loop. The
// actor calls this immediately unless a tune/metronome owns the playback
// channel; speakStart then installs the stream and this runs once that PCM
// stream acknowledges completion.
func (t *Terminal) startTTS(s *ttsStream) {
	t.awaitBoardRecEnd()
	s.started = true
	t.playback.tts = s
	t.playback.awaitAck = 0
	t.playback.awaitPCM = false
	t.screen.mode = modeSpeaking
	t.ordered(proto.MsgTTSCtrl, proto.ProtoTTSCtrl{Op: proto.TtsOpStart, AudioID: s.id}.Encode())
	go s.run()
}

func (t *Terminal) speakStart(ev termEvent) {
	if ev.c == nil {
		return
	}
	voice := t.voice(ev.c.Voice)
	id := ev.c.StreamID
	if id == 0 {
		id = t.deps.e.nextStream()
	}
	s := newTTSStream(t, id, voice)
	if t.playback.pcm != nil || t.playback.awaitPCM {
		// Firmware rejects a second stream while a tune/metronome still owns
		// the single playback channel, and its end would cut that stream
		// short. Buffer the reply until the channel is acknowledged free.
		t.cancelDeferredTTS()
		owner := t.playback.awaitAck
		if t.playback.pcm != nil {
			owner = t.playback.pcm.id
		}
		t.logf("tts: stream %d deferred behind pcm %d", s.id, owner)
		t.playback.tts = s
		return
	}
	if t.playback.tts != nil || t.playback.awaitAck != 0 || t.playback.heldDone != 0 {
		t.stopAudio(true)
	}
	t.startTTS(s)
}

func (t *Terminal) speakOnce(voiceID, text string, pin bool) {
	t.stopAudio(true)
	s := newTTSStream(t, t.deps.e.nextStream(), t.voice(voiceID))
	s.pin = pin
	s.push(text)
	s.endInput()
	t.startTTS(s)
}

// pcmStream plays generated PCM (metronome or tune) over the same TTS start /
// PCM / end control path as speech. It paces chunks against a small lead so a
// long metronome cannot overflow the queue, while Stop cancels immediately.
type pcmStream struct {
	t    *Terminal
	id   uint64
	ctx  context.Context
	stop context.CancelFunc
	done chan struct{}
}

func (s *pcmStream) cancel() { s.stop() }

func (t *Terminal) startPCMStream(id uint64, produce func(context.Context) (<-chan []byte, error)) *pcmStream {
	if t.playback.tts != nil || t.playback.pcm != nil || t.playback.awaitAck != 0 || t.playback.heldDone != 0 {
		t.stopAudio(true)
	}
	t.awaitBoardRecEnd()
	ctx, cancel := context.WithCancel(context.Background())
	chunks, err := produce(ctx)
	if err != nil {
		closed := make(chan []byte)
		close(closed)
		chunks = closed
	}
	s := &pcmStream{t: t, id: id, ctx: ctx, stop: cancel, done: make(chan struct{})}
	t.playback.pcm = s
	t.playback.awaitAck = 0
	t.playback.awaitPCM = false
	t.screen.mode = modeSpeaking
	t.ordered(proto.MsgTTSCtrl, proto.ProtoTTSCtrl{Op: proto.TtsOpStart, AudioID: id}.Encode())
	go s.run(chunks)
	return s
}

func (s *pcmStream) run(chunks <-chan []byte) {
	completed := false
	defer func() {
		close(s.done)
		if !completed {
			s.t.event(evPCMStreamDone, func(ev *termEvent) {
				ev.pcmPlay = s
				ev.aborted = true
			})
		}
	}()
	pacer := ttsPacer{maxLead: 200 * time.Millisecond}
	for {
		select {
		case <-s.ctx.Done():
			return
		case chunk, ok := <-chunks:
			if !ok {
				completed = true
				s.t.event(evPCMStreamDone, func(ev *termEvent) { ev.pcmPlay = s })
				return
			}
			if !pacer.wait(s.ctx, len(chunk)) || !s.t.pcmBlocking(s.ctx, chunk) {
				s.cancel()
				return
			}
		}
	}
}

// chunkPCM slices an already-rendered buffer without copying it. The producer
// honours ctx so a tune stops on the same tap as speech.
func chunkPCM(ctx context.Context, pcm []byte, size int) <-chan []byte {
	if size <= 0 {
		size = 2048
	}
	out := make(chan []byte)
	go func() {
		defer close(out)
		for len(pcm) > 0 {
			n := min(size*2, len(pcm))
			chunk := pcm[:n]
			pcm = pcm[n:]
			select {
			case out <- chunk:
			case <-ctx.Done():
				return
			}
		}
	}()
	return out
}

func (t *Terminal) emitPlaybackDone(id uint64, aborted bool) {
	t.deps.e.emit("playback.done", map[string]any{
		"terminal_id": t.info.id, "stream_id": id, "aborted": aborted,
		"underruns_delta": 0,
	})
}

func (t *Terminal) cancelDeferredTTS() {
	if t.playback.tts != nil && !t.playback.tts.started {
		t.playback.tts.cancel()
		t.playback.tts = nil
	}
}

func (t *Terminal) settlePlayback(id uint64, aborted bool) {
	if t.screen.mode == modeSpeaking {
		t.screen.mode = modeIdle
	}
	if held := t.playback.heldDone; held != 0 {
		t.playback.heldDone = 0
		t.emitPlaybackDone(held, aborted || t.playback.heldAborted)
	}
	t.emitPlaybackDone(id, aborted)
}

func (t *Terminal) finishStream(id uint64, isPCM, aborted bool) {
	if aborted {
		if isPCM {
			t.cancelDeferredTTS()
		}
		t.settlePlayback(id, true)
		return
	}
	t.playback.awaitAck = id
	t.playback.awaitPCM = isPCM
	t.screen.mode = modeSpeaking
	nc := t.native()
	if nc == nil || !nc.enqueueOrderedEnd(proto.MsgTTSCtrl, proto.ProtoTTSCtrl{Op: proto.TtsOpEnd, AudioID: id}.Encode()) {
		t.playback.awaitAck, t.playback.awaitPCM = 0, false
		if isPCM {
			t.cancelDeferredTTS()
		}
		t.settlePlayback(id, true)
	}
}

func (t *Terminal) handleAck(m proto.ProtoTTSAck) {
	if t.playback.awaitAck == 0 || m.AudioID != t.playback.awaitAck {
		// The firmware interrupts a stream that is still open (record start,
		// link loss, another stop) and reports its id as aborted. Settle it
		// here instead of waiting for an end ack that will never come.
		if m.Aborted != 0 && t.playback.pcm != nil && t.playback.pcm.id == m.AudioID {
			t.playback.pcm.cancel()
			t.playback.pcm = nil
			t.playback.awaitAck, t.playback.awaitPCM = 0, false
			t.cancelDeferredTTS()
			t.settlePlayback(m.AudioID, true)
			return
		}
		// A rejected start (or an interrupted stream) still reports its id.
		// Never retry; settle the active speech stream so the terminal returns
		// to idle and the brain receives playback.done.
		if m.Aborted != 0 && t.playback.tts != nil && m.AudioID == t.playback.tts.id {
			t.logf("tts: stream %d aborted before its end (awaiting %d)", m.AudioID, t.playback.awaitAck)
			t.playback.tts.cancel()
			t.playback.tts = nil
			t.playback.awaitAck, t.playback.awaitPCM = 0, false
			t.settlePlayback(m.AudioID, true)
			return
		}
		return
	}
	id := t.playback.awaitAck
	wasPCM := t.playback.awaitPCM
	t.playback.awaitAck, t.playback.awaitPCM = 0, false

	if wasPCM {
		if d := t.playback.tts; d != nil && !d.started {
			// The tune/metronome acknowledged completion, so the playback
			// channel is free. A capture that interrupted it makes the reply
			// stale; otherwise promote the buffered speech in order.
			if t.capture.active.Load() != nil {
				t.cancelDeferredTTS()
				t.settlePlayback(id, true)
				return
			}
			// Hold this PCM stream's playback.done until the deferred speech
			// finishes, so the brain keeps the speaking state for the whole
			// audible sequence.
			t.playback.heldDone, t.playback.heldAborted = id, m.Aborted != 0
			t.logf("tts: stream %d promoted after pcm %d ack", d.id, id)
			t.startTTS(d)
			return
		}
	}

	t.settlePlayback(id, m.Aborted != 0)
}

func (t *Terminal) stopAudio(aborted bool) {
	var ttsID uint64
	if t.playback.tts != nil {
		if t.playback.tts.started {
			ttsID = t.playback.tts.id
		}
		t.playback.tts.cancel()
		t.playback.tts = nil
	}
	var pcmID uint64
	if t.playback.pcm != nil {
		pcmID = t.playback.pcm.id
		t.playback.pcm.cancel()
		t.playback.pcm = nil
	}
	id := t.playback.awaitAck
	t.playback.awaitAck, t.playback.awaitPCM = 0, false
	t.screen.mode = modeIdle
	if nc := t.native(); nc != nil {
		nc.drainPCM()
	}
	for _, sid := range []uint64{ttsID, pcmID, id} {
		if sid != 0 {
			t.ctrl(proto.MsgTTSCtrl, proto.ProtoTTSCtrl{Op: proto.TtsOpStop, AudioID: sid}.Encode())
			t.emitPlaybackDone(sid, aborted)
		}
	}
	// A tune whose ack was already held back still owes the brain its done.
	if held := t.playback.heldDone; held != 0 {
		t.playback.heldDone = 0
		t.emitPlaybackDone(held, aborted)
	}
}
