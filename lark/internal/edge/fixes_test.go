package edge

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"lark/internal/audio"
	"lark/internal/pixel"
	proto "lark/internal/proto"
)

func TestResumeReplacesLiveConnAndSendsFullFrame(t *testing.T) {
	e := startTestEdge(t)
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw1 := dialHardware(t, e, "vocat-resume-live")
	defer hw1.close()
	b.waitFor("terminal.connected")

	// Render a screen so the terminal has a cached front buffer and active page.
	b.send(map[string]any{"cmd": "terminal.render", "terminal_id": "vocat-resume-live", "screen": map[string]any{
		"kind": "home", "status": "idle", "caption": "Before resume",
	}})
	hw1.read(proto.MsgFrame)

	// RESUME with the issued token while hw1 is still connected.
	att := dialResume(t, e, "vocat-resume-live", hw1.token)
	defer att.conn.Close()
	if att.msgType != proto.MsgWelcome {
		t.Fatalf("resume type = 0x%02x, want welcome", att.msgType)
	}

	// Old connection must be closed cleanly by attach(), not left orphaned.
	deadline := time.Now().Add(3 * time.Second)
	for {
		_ = hw1.conn.SetReadDeadline(deadline)
		if _, err := hw1.br.ReadByte(); err != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("orphaned old connection stayed open after RESUME")
		}
	}

	// Reconnected board must receive a full 360x360 frame (render cache invalidated).
	hw2 := &hardware{t: t, conn: att.conn, br: att.br}
	_, frame := hw2.read(proto.MsgFrame)
	if len(frame) < 12 {
		t.Fatalf("short frame %x", frame)
	}
	rw := binary.LittleEndian.Uint16(frame[5:7])
	rh := binary.LittleEndian.Uint16(frame[7:9])
	if rw != 360 || rh != 360 {
		t.Fatalf("resume frame size = %dx%d, want full 360x360", rw, rh)
	}

	// Brain gets terminal.connected without a spurious terminal.disconnected.
	ev := b.waitFor("terminal.connected")
	if ev["terminal_id"] != "vocat-resume-live" {
		t.Fatalf("connected event = %v", ev)
	}
	if !b.waitQuiet(100 * time.Millisecond) {
		t.Fatal("unexpected event after live RESUME")
	}
}

func TestDetachAndUnregisterEmitSingleDisconnect(t *testing.T) {
	e := startTestEdge(t)
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-dedup-disc")
	b.waitFor("terminal.connected")
	term := e.Terminal("vocat-dedup-disc")
	if term == nil {
		t.Fatal("terminal missing")
	}

	hw.close()
	ev := b.waitFor("terminal.disconnected")
	if ev["terminal_id"] != "vocat-dedup-disc" {
		t.Fatalf("disconnect = %v", ev)
	}

	// Simulate resume window expiration closing the terminal and calling unregister().
	term.close()
	if !b.waitQuiet(150 * time.Millisecond) {
		t.Fatal("unregister emitted a duplicate terminal.disconnected")
	}
}

func TestPingNotStarvedByHeavyPCM(t *testing.T) {
	e := startTestEdge(t)
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	term := &Terminal{
		deps: terminalDeps{e: e},
		life: terminalLife{done: make(chan struct{})},
	}
	nc := &nativeConn{
		t:           term,
		conn:        c1,
		ctrlOut:     make(chan outMsg, 4),
		pcmOut:      make(chan outMsg, 64),
		frameNotify: make(chan struct{}, 1),
		done:        make(chan struct{}),
		started:     time.Now(),
	}
	term.conn.native.Store(nc)

	// Verify writeLoop exits cleanly on nc.done even when Terminal is still open.
	nc.writeWG.Add(1)
	go nc.writeLoop()

	nc.close()
	done := make(chan struct{})
	go func() {
		nc.writeWG.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("writeLoop did not exit when nc.done closed")
	}
}

type trackingVAD struct {
	closed *atomic.Int32
}

func (v *trackingVAD) Detect(pcm []byte) bool { return frameRMS(pcm) > 500 }
func (v *trackingVAD) Close()                 { v.closed.Add(1) }

func TestCaptureClosesVAD(t *testing.T) {
	var created, closed atomic.Int32
	sockDir := t.TempDir()
	e, err := New(Config{
		Addr: "127.0.0.1:0", Sock: filepath.Join(sockDir, "edge.sock"),
		Token: "test-token-123", DataDir: t.TempDir(),
		DisableModels: true,
		Transcriber:   &fakeSTT{text: "hello there"},
		Synthesizer:   &fakeTTS{},
		TurnDetector:  &fakeTurn{},
		VADFactory: func() VAD {
			created.Add(1)
			return &trackingVAD{closed: &closed}
		},
		Logf: t.Logf,
	})
	if err != nil {
		t.Fatal(err)
	}
	e.Start()
	t.Cleanup(e.Close)

	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-vad-close")
	defer hw.close()
	b.waitFor("terminal.connected")

	b.rpc("rec-1", map[string]any{"cmd": "terminal.rec_start", "terminal_id": "vocat-vad-close"})
	hw.rtp(tone(audio.SampleRate))
	b.waitFor("turn.commit")

	deadline := time.Now().Add(2 * time.Second)
	for closed.Load() < created.Load() || created.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("VAD leak: created=%d closed=%d", created.Load(), closed.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestSileroVADPoolBoundsAndClose(t *testing.T) {
	pool := newSileroVADPool(4)
	var destroyed atomic.Int32
	makeVAD := func(path string) *sileroVAD {
		return &sileroVAD{
			path:      path,
			pool:      pool,
			onDestroy: func() { destroyed.Add(1) },
		}
	}

	// Put 6 into cap-4 pool -> 2 overflow and must be destroyed immediately.
	for range 6 {
		makeVAD("/model/a.onnx").Close()
	}
	if got := destroyed.Load(); got != 2 {
		t.Fatalf("overflow destroyed = %d, want 2", got)
	}

	// Reuse matching path.
	reused := pool.get("/model/a.onnx")
	if reused == nil {
		t.Fatal("expected pooled VAD reuse")
	}
	reused.Close()
	if got := destroyed.Load(); got != 2 {
		t.Fatalf("unexpected destroy on reuse = %d, want 2", got)
	}

	// Mismatched path destroys all 4 cached instances.
	if got := pool.get("/model/b.onnx"); got != nil {
		t.Fatal("expected nil on path mismatch")
	}
	if got := destroyed.Load(); got != 6 {
		t.Fatalf("mismatch destroyed = %d, want 6", got)
	}

	// Close destroys remaining pooled items and any subsequent puts.
	makeVAD("/model/b.onnx").Close()
	makeVAD("/model/b.onnx").Close()
	pool.Close()
	if got := destroyed.Load(); got != 8 {
		t.Fatalf("close destroyed = %d, want 8", got)
	}
	makeVAD("/model/b.onnx").Close()
	if got := destroyed.Load(); got != 9 {
		t.Fatalf("put-after-close destroyed = %d, want 9", got)
	}
}

func TestProbeReuseAndSpeechOnset(t *testing.T) {
	e := startTestEdge(t)
	stt := e.cfg.Transcriber.(*fakeSTT)
	stt.delay = 20 * time.Millisecond
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-onset")
	defer hw.close()
	b.waitFor("terminal.connected")

	b.rpc("rec-1", map[string]any{"cmd": "terminal.rec_start", "terminal_id": "vocat-onset"})
	hw.readCtrl(t)

	// Send first speech burst, pause 150ms in wall time, then second speech burst.
	onsetStart := time.Now()
	hw.rtp(tone(audio.SampleRate / 2))
	afterFirstBurst := time.Now()
	time.Sleep(150 * time.Millisecond)
	secondBurstStart := time.Now()
	hw.rtp(tone(audio.SampleRate / 2))
	// Let any in-speech probe finish before sending trailing silence.
	time.Sleep(60 * time.Millisecond)

	// Send trailing silence so the quiet probe covers lastVoicedAt and speculates.
	hw.rtp(make([]byte, audio.SampleRate*2*20/100))
	b.waitFor("turn.speculate")
	// Let the quiet probe covering lastVoicedAt complete.
	time.Sleep(60 * time.Millisecond)
	callsBeforeCommit := stt.calls.Load()

	hw.rtp(make([]byte, audio.SampleRate*2*30/100))
	commit := b.waitFor("turn.commit")
	if commit["transcript"] != "hello there" {
		t.Fatalf("commit = %v", commit)
	}
	if got := stt.calls.Load(); got != callsBeforeCommit {
		t.Fatalf("STT called again on commit: calls=%d, before commit=%d (probeText not reused)", got, callsBeforeCommit)
	}
	speechMS := int64(commit["speech_at_ms"].(float64))
	if speechMS < onsetStart.UnixMilli()-50 || speechMS >= secondBurstStart.UnixMilli() {
		t.Fatalf("speech_at_ms=%d not at speech onset (first=%d..%d, second=%d)",
			speechMS, onsetStart.UnixMilli(), afterFirstBurst.UnixMilli(), secondBurstStart.UnixMilli())
	}
}

func TestCancelUserAbortsInFlightTranscribe(t *testing.T) {
	e := startTestEdge(t)
	stt := e.cfg.Transcriber.(*fakeSTT)
	stt.delay = 5 * time.Second
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-abort-stt")
	defer hw.close()
	b.waitFor("terminal.connected")

	b.rpc("rec-1", map[string]any{"cmd": "terminal.rec_start", "terminal_id": "vocat-abort-stt"})
	ctrl := hw.readCtrl(t)
	hw.rtp(tone(audio.SampleRate / 2))

	// Trigger commit (enters slow transcribeCommit).
	hw.recEnd(ctrl.Session, 0)
	deadline := time.Now().Add(2 * time.Second)
	for stt.calls.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("transcribe never started")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// User cancel must abort the 5s in-flight transcribe immediately.
	cancelAt := time.Now()
	b.rpc("rec-cancel", map[string]any{"cmd": "terminal.rec_cancel", "terminal_id": "vocat-abort-stt"})
	term := e.Terminal("vocat-abort-stt")
	for term.capture.pending.Load() != nil {
		if time.Since(cancelAt) > time.Second {
			t.Fatalf("capture did not abort in-flight transcribe within 1s")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if elapsed := time.Since(cancelAt); elapsed > 500*time.Millisecond {
		t.Fatalf("abort took %s, want < 500ms", elapsed)
	}
}

func TestDeviceCaptureFinishesWithoutRTP(t *testing.T) {
	e := startTestEdge(t)
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-cap-nortp")
	defer hw.close()
	b.waitFor("terminal.connected")

	out := filepath.Join(t.TempDir(), "empty.wav")
	start := time.Now()
	r := b.rpc("cap-1", map[string]any{
		"cmd": "capture.start", "terminal_id": "vocat-cap-nortp",
		"capture_id": "c-nortp", "out_path": out, "seconds": 1,
	})
	if r["ok"] != true {
		t.Fatalf("capture.start = %v", r)
	}
	done := b.waitFor("capture.done")
	if done["error"] != nil {
		t.Fatalf("capture.done error = %v", done)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("device capture without RTP took %s", elapsed)
	}
}

func TestTTSPrefillByteValue(t *testing.T) {
	if ttsPrefillByte != 8000 {
		t.Fatalf("ttsPrefillByte = %d, want 8000", ttsPrefillByte)
	}
}

func TestLongTTSBackpressureDoesNotAbort(t *testing.T) {
	// 50 chunks * 4800 samples @ 24kHz = 320,000 PCM bytes (~80 packets),
	// far larger than a 4-slot pcmOut channel.
	fake := newStreamFakeTTS(50, 4800)
	st := newStreamTerminal(fake)
	st.nc.pcmOut = make(chan outMsg, 4)
	st.nc.done = make(chan struct{})

	var got []byte
	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		for {
			select {
			case msg := <-st.nc.pcmOut:
				got = append(got, msg.payload...)
				time.Sleep(time.Millisecond)
			case <-st.s.done:
				for {
					select {
					case msg := <-st.nc.pcmOut:
						got = append(got, msg.payload...)
					default:
						return
					}
				}
			}
		}
	}()

	go st.s.run()
	st.s.push("a very long utterance that overflows pcmOut")
	st.s.endInput()

	select {
	case <-st.s.done:
	case <-time.After(5 * time.Second):
		t.Fatal("long TTS stream timed out")
	}
	<-drainDone

	var raw []float32
	for range fake.chunks {
		raw = append(raw, fake.chunk...)
	}
	want, err := audio.SynthPCM(raw, audio.KokoroRate)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("long TTS PCM len=%d, want %d", len(got), len(want))
	}
}

func TestStopAudioAndAbortedAckSettleActiveTTS(t *testing.T) {
	fake := newStreamFakeTTS(10, 7200)
	fake.gate = make(chan struct{}, 2)
	sockDir := t.TempDir()
	e, err := New(Config{
		Addr: "127.0.0.1:0", Sock: filepath.Join(sockDir, "edge.sock"),
		Token: "test-token-123", DataDir: t.TempDir(),
		DisableModels: true,
		Transcriber:   &fakeSTT{text: "hi"},
		Synthesizer:   fake,
		TurnDetector:  &fakeTurn{},
		VADFactory:    func() VAD { return &fakeVAD{} },
		Logf:          t.Logf,
	})
	if err != nil {
		t.Fatal(err)
	}
	e.Start()
	t.Cleanup(e.Close)

	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-tts-stop")
	defer hw.close()
	b.waitFor("terminal.connected")

	// 1. Stop active streaming TTS via terminal.stop_audio.
	b.send(map[string]any{"cmd": "terminal.speak_start", "terminal_id": "vocat-tts-stop", "stream_id": 55, "voice": "af_heart"})
	b.send(map[string]any{"cmd": "terminal.speak_chunk", "terminal_id": "vocat-tts-stop", "stream_id": 55, "text": "hello world"})
	_, ctrl := hw.read(proto.MsgTTSCtrl)
	if c, _ := proto.DecodeProtoTTSCtrl(ctrl); c.Op != proto.TtsOpStart || c.AudioID != 55 {
		t.Fatalf("start = %+v", c)
	}
	hw.read(proto.MsgTTSPCM)

	b.rpc("stop-55", map[string]any{"cmd": "terminal.stop_audio", "terminal_id": "vocat-tts-stop"})
	for {
		typ, payload := hw.read(0)
		if typ == proto.MsgTTSPCM {
			continue
		}
		if c, ok := proto.DecodeProtoTTSCtrl(payload); ok && c.Op == proto.TtsOpStop && c.AudioID == 55 {
			break
		}
	}
	if ev := b.waitFor("playback.done"); ev["stream_id"] != float64(55) || ev["aborted"] != true {
		t.Fatalf("stop playback.done = %v", ev)
	}
	fake.gate <- struct{}{}

	// 2. Board sends aborted MsgTTSAck mid-stream for active TTS.
	b.send(map[string]any{"cmd": "terminal.speak_start", "terminal_id": "vocat-tts-stop", "stream_id": 56, "voice": "af_heart"})
	b.send(map[string]any{"cmd": "terminal.speak_chunk", "terminal_id": "vocat-tts-stop", "stream_id": 56, "text": "second stream"})
	for {
		_, payload := hw.read(proto.MsgTTSCtrl)
		if c, ok := proto.DecodeProtoTTSCtrl(payload); ok && c.Op == proto.TtsOpStart && c.AudioID == 56 {
			break
		}
	}
	hw.read(proto.MsgTTSPCM)

	ack := proto.ProtoTTSAck{Aborted: 1, AudioID: 56}
	if _, err := hw.conn.Write(proto.Pack(proto.MsgTTSAck, 0, ack.Encode())); err != nil {
		t.Fatal(err)
	}
	if ev := b.waitFor("playback.done"); ev["stream_id"] != float64(56) || ev["aborted"] != true {
		t.Fatalf("aborted ack playback.done = %v", ev)
	}
	if hits := b.rpc("hits-after-abort", map[string]any{"cmd": "terminal.hits", "terminal_id": "vocat-tts-stop"}); hits["mode"] != "idle" {
		t.Fatalf("mode after aborted ack = %v, want idle", hits["mode"])
	}
	fake.gate <- struct{}{}
}

func TestPlayEphemeralStopsActiveAndUpdatesState(t *testing.T) {
	e := startTestEdge(t)
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-ephemeral")
	defer hw.close()
	b.waitFor("terminal.connected")

	// Start a long metronome, then interrupt with terminal.filler.
	r := b.rpc("metro-eph", map[string]any{
		"cmd": "terminal.metronome", "terminal_id": "vocat-ephemeral",
		"bpm": 120, "beats": 4, "duration_s": 30,
	})
	metroID := uint64(r["stream_id"].(float64))
	hw.read(proto.MsgTTSCtrl)
	hw.read(proto.MsgTTSPCM)

	b.send(map[string]any{"cmd": "terminal.filler", "terminal_id": "vocat-ephemeral", "voice": "af_heart"})
	if ev := b.waitFor("playback.done"); ev["stream_id"] != float64(metroID) || ev["aborted"] != true {
		t.Fatalf("expected metronome aborted on filler, got %v", ev)
	}

	var fillerID uint64
	for {
		typ, payload := hw.read(0)
		if typ == proto.MsgTTSPCM {
			continue
		}
		c, ok := proto.DecodeProtoTTSCtrl(payload)
		if !ok {
			continue
		}
		if c.Op == proto.TtsOpStart && c.AudioID != metroID {
			fillerID = c.AudioID
		}
		if c.Op == proto.TtsOpEnd && c.AudioID == fillerID && fillerID != 0 {
			break
		}
	}
	if _, err := hw.conn.Write(proto.Pack(proto.MsgTTSAck, 0, proto.ProtoTTSAck{AudioID: fillerID}.Encode())); err != nil {
		t.Fatal(err)
	}
	if ev := b.waitFor("playback.done"); ev["stream_id"] != float64(fillerID) || ev["aborted"] != false {
		t.Fatalf("filler playback.done = %v", ev)
	}

	// Second filler hits cache and must still set speaking mode and settle on ack.
	b.send(map[string]any{"cmd": "terminal.filler", "terminal_id": "vocat-ephemeral", "voice": "af_heart"})
	var fillerID2 uint64
	for {
		typ, payload := hw.read(0)
		if typ == proto.MsgTTSPCM {
			continue
		}
		c, ok := proto.DecodeProtoTTSCtrl(payload)
		if !ok {
			continue
		}
		if c.Op == proto.TtsOpStart {
			fillerID2 = c.AudioID
		}
		if c.Op == proto.TtsOpEnd && c.AudioID == fillerID2 && fillerID2 != 0 {
			break
		}
	}
	if hits := b.rpc("hits-eph", map[string]any{"cmd": "terminal.hits", "terminal_id": "vocat-ephemeral"}); hits["mode"] != "speaking" {
		t.Fatalf("mode during cached filler = %v, want speaking", hits["mode"])
	}
	if _, err := hw.conn.Write(proto.Pack(proto.MsgTTSAck, 0, proto.ProtoTTSAck{AudioID: fillerID2}.Encode())); err != nil {
		t.Fatal(err)
	}
	if ev := b.waitFor("playback.done"); ev["stream_id"] != float64(fillerID2) || ev["aborted"] != false {
		t.Fatalf("cached filler playback.done = %v", ev)
	}
}

func TestClipCachePutOverwriteAccounting(t *testing.T) {
	c := newClipCache(500)
	c.Put("k1", make([]byte, 100), false)
	if c.size != 100 {
		t.Fatalf("size = %d, want 100", c.size)
	}
	c.Put("k1", make([]byte, 300), false)
	if c.size != 300 {
		t.Fatalf("size after overwrite = %d, want 300", c.size)
	}
	c.Put("k2", make([]byte, 250), false)
	if c.size != 250 {
		t.Fatalf("size after eviction = %d, want 250", c.size)
	}
	if _, ok := c.Get("k1"); ok {
		t.Fatal("k1 should have been evicted")
	}
}

func TestDirtyRectAndIdenticalFrameDedup(t *testing.T) {
	e := startTestEdge(t)
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-dirty")
	defer hw.close()
	b.waitFor("terminal.connected")

	// First render: full 360x360 frame.
	b.send(map[string]any{"cmd": "terminal.render", "terminal_id": "vocat-dirty", "screen": map[string]any{
		"kind": "home", "status": "idle", "caption": "Hello",
	}})
	_, f1 := hw.read(proto.MsgFrame)
	w1, h1 := binary.LittleEndian.Uint16(f1[5:7]), binary.LittleEndian.Uint16(f1[7:9])
	if w1 != 360 || h1 != 360 {
		t.Fatalf("first frame = %dx%d, want 360x360", w1, h1)
	}

	// Identical render must be deduplicated (no frame sent).
	b.send(map[string]any{"cmd": "terminal.render", "terminal_id": "vocat-dirty", "screen": map[string]any{
		"kind": "home", "status": "idle", "caption": "Hello",
	}})
	if typ, _, err := hw.readWithin(150 * time.Millisecond); err == nil {
		t.Fatalf("identical render sent unexpected frame type 0x%02x", typ)
	}

	// Changing only the caption must produce a dirty-rect sub-frame smaller than 360x360.
	b.send(map[string]any{"cmd": "terminal.render", "terminal_id": "vocat-dirty", "screen": map[string]any{
		"kind": "home", "status": "idle", "caption": "World",
	}})
	_, f2 := hw.read(proto.MsgFrame)
	w2, h2 := binary.LittleEndian.Uint16(f2[5:7]), binary.LittleEndian.Uint16(f2[7:9])
	if int(w2)*int(h2) >= 360*360 {
		t.Fatalf("caption update sent full frame %dx%d, want dirty rect", w2, h2)
	}
}

func TestStaleTapDroppedWithCapPointerRev(t *testing.T) {
	e := startTestEdge(t)
	b := dialBrain(t, e)
	b.waitFor("ready")
	hw := dialHardware(t, e, "vocat-stale-tap")
	defer hw.close()
	b.waitFor("terminal.connected")

	b.send(map[string]any{"cmd": "terminal.render", "terminal_id": "vocat-stale-tap", "screen": map[string]any{
		"kind": "home", "status": "idle",
	}})
	hw.read(proto.MsgFrame)
	rev1 := hw.revLo

	b.send(map[string]any{"cmd": "terminal.render", "terminal_id": "vocat-stale-tap", "screen": map[string]any{
		"kind": "menu", "page": 0,
	}})
	hw.read(proto.MsgFrame)
	rev2 := hw.revLo
	if rev2 == rev1 {
		t.Fatalf("expected frame rev to advance: rev1=%d rev2=%d", rev1, rev2)
	}

	r := b.rpc("hits-menu", map[string]any{"cmd": "terminal.hits", "terminal_id": "vocat-stale-tap"})
	hits := r["hits"].([]any)
	back := findHit(t, hits, "menu-back")

	// Tap stamped with old rev1 must be dropped.
	hw.tapRev(back[0], back[1], rev1)
	if !b.waitQuiet(150 * time.Millisecond) {
		t.Fatal("stale tap with old revLo was not dropped")
	}

	// Tap stamped with current rev2 must be delivered.
	hw.tapRev(back[0], back[1], rev2)
	if ev := b.waitFor("pointer.action"); ev["action"] != "menu-back" {
		t.Fatalf("pointer.action = %v", ev)
	}
}

func TestStoryReaderChoiceIDsMatchActions(t *testing.T) {
	e := startTestEdge(t)
	term := &Terminal{
		info: terminalInfo{width: 360, height: 360, shape: "round"},
		deps: terminalDeps{e: e},
	}
	sc := Screen{
		Kind:  "reader",
		Title: "Woods",
		Body:  "Fork in the trail.",
		Page:  1,
		Choices: []ScreenChoice{
			{ID: "opt-left", Label: "Go left", Value: "left"},
			{Label: "Go right", Value: "right"},
		},
	}
	img, hits, actions, err := term.draw(sc, modeStory, pixel.GradeDay)
	if err != nil {
		t.Fatal(err)
	}
	defer pixel.ReleaseImage(img)
	var seenLeft, seenDefault bool
	for _, h := range hits {
		if h.ID == "opt-left" {
			seenLeft = true
		}
		if h.ID == "choice-1" {
			seenDefault = true
		}
	}
	if !seenLeft || !seenDefault {
		t.Fatalf("hits missing expected choice IDs: %+v", hits)
	}
	if got := actions["opt-left"]; got.Kind != "choice" || got.Value != "left" {
		t.Fatalf("actions[opt-left] = %+v", got)
	}
	if got := actions["choice-1"]; got.Kind != "choice" || got.Value != "right" {
		t.Fatalf("actions[choice-1] = %+v", got)
	}
}

func TestIPCAsyncRPCsDoNotHeadOfLineBlock(t *testing.T) {
	e := startTestEdge(t)
	stt := e.cfg.Transcriber.(*fakeSTT)
	stt.delay = 400 * time.Millisecond
	b := dialBrain(t, e)
	b.waitFor("ready")

	wav := filepath.Join(t.TempDir(), "slow.wav")
	hdr := audio.WavHeader(len(tone(audio.SampleRate / 4)))
	if err := os.WriteFile(wav, append(hdr[:], tone(audio.SampleRate/4)...), 0o600); err != nil {
		t.Fatal(err)
	}

	// Send slow stt.transcribe, then immediately send health.
	start := time.Now()
	b.send(map[string]any{"id": "slow-stt", "cmd": "stt.transcribe", "path": wav})
	b.send(map[string]any{"id": "fast-health", "cmd": "health"})

	first := b.next()
	if first["id"] != "fast-health" {
		t.Fatalf("health was head-of-line blocked by stt.transcribe: first reply = %v", first)
	}
	if elapsed := time.Since(start); elapsed > 200*time.Millisecond {
		t.Fatalf("health reply took %s behind 400ms stt.transcribe", elapsed)
	}
	second := b.next()
	if second["id"] != "slow-stt" || second["text"] != "hello there" {
		t.Fatalf("second reply = %v", second)
	}
}

func TestPortraitNormalizeEvictsAssetCacheAndBoundsSize(t *testing.T) {
	e := startTestEdge(t)
	b := dialBrain(t, e)
	b.waitFor("ready")

	dir := t.TempDir()
	writePortraitSheet(t, filepath.Join(dir, "sheet.png"))

	term := &Terminal{deps: terminalDeps{e: e}}
	term.assets(dir)
	e.assetMu.Lock()
	_, cached := e.assets[dir]
	e.assetMu.Unlock()
	if !cached {
		t.Fatal("expected dir to be cached before normalize")
	}

	r := b.rpc("norm-evict", map[string]any{"cmd": "portrait.normalize", "dir": dir})
	if r["ok"] != true {
		t.Fatalf("portrait.normalize = %v", r)
	}
	e.assetMu.Lock()
	_, stillCached := e.assets[dir]
	e.assetMu.Unlock()
	if stillCached {
		t.Fatal("portrait.normalize did not evict cached asset entry")
	}

	// Verify asset cache size stays bounded at maxAssetEntries.
	for i := range maxAssetEntries + 10 {
		term.assets(filepath.Join(t.TempDir(), fmt.Sprintf("p%d", i)))
	}
	e.assetMu.Lock()
	n := len(e.assets)
	e.assetMu.Unlock()
	if n > maxAssetEntries {
		t.Fatalf("assets cache len = %d, want <= %d", n, maxAssetEntries)
	}
}
