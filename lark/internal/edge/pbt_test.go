package edge

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"strings"
	"testing"
	"time"

	"lark/internal/audio"
	proto "lark/internal/proto"
)

// TestPBTTTSPacerRespectsBoardRingBuffer models the ESP32's 12 s ring buffer
// (TTS_BUFFER_MS = 12000 -> 384,000 bytes at 16 kHz s16le) draining in real
// time while TTS streams arbitrarily long multi-sentence bursts with
// random LLM pauses, synthesis speeds, and chunk sizes.
func TestPBTTTSPacerRespectsBoardRingBuffer(t *testing.T) {
	const (
		bytesPerSec   = sampleRate * 2 // 32,000 B/s
		boardRingByte = 12 * bytesPerSec
	)
	rng := rand.New(rand.NewPCG(0x1a2b3c4d, 0x5e6f7081))

	for trial := range 400 {
		now := time.Unix(1_700_000_000, 0)
		buffered := 0
		maxBuffered := 0
		totalSent := 0
		totalDrained := 0

		advance := func(d time.Duration) {
			if d <= 0 {
				return
			}
			now = now.Add(d)
			drain := int((d * bytesPerSec) / time.Second)
			if drain > buffered {
				drain = buffered
			}
			buffered -= drain
			totalDrained += drain
		}

		pacer := ttsPacer{
			maxLead: ttsMaxLead,
			now:     func() time.Time { return now },
			sleep: func(ctx context.Context, d time.Duration) bool {
				if ctx.Err() != nil {
					return false
				}
				advance(d)
				return true
			},
		}

		ctx := context.Background()
		sentences := 1 + rng.IntN(25) // up to ~2+ minutes of speech
		for range sentences {
			// Random LLM pause between sentences (0 ms to 15 s).
			if rng.IntN(4) == 0 {
				advance(time.Duration(rng.IntN(15_000)) * time.Millisecond)
			}
			// Sentence duration: 0.2 s to 10 s of 16 kHz PCM.
			sentBytes := (6400 + rng.IntN(10*bytesPerSec)) &^ 1
			// Synthesis speed: 2x to 20x real time.
			synthSpeed := 2 + rng.IntN(19)
			for rem := sentBytes; rem > 0; {
				n := min(pcmPacket, rem)
				// Time spent synthesizing this packet before sending.
				synthDur := time.Duration(n) * time.Second / time.Duration(bytesPerSec*synthSpeed)
				advance(synthDur)
				if !pacer.wait(ctx, n) {
					t.Fatalf("trial %d: pacer unexpectedly cancelled", trial)
				}
				buffered += n
				totalSent += n
				if buffered > maxBuffered {
					maxBuffered = buffered
				}
				if buffered > boardRingByte {
					t.Fatalf("trial %d: board ring overflowed (%d > %d bytes; ttsMaxLead=%s)",
						trial, buffered, boardRingByte, ttsMaxLead)
				}
				// Must never exceed maxLead + 1 packet of quantization slack.
				if buffered > int(ttsMaxLead/time.Second)*bytesPerSec+pcmPacket*2 {
					t.Fatalf("trial %d: buffered %d bytes exceeded lead budget", trial, buffered)
				}
				rem -= n
			}
		}
		// Drain remaining audio on board and verify exact byte conservation.
		advance(20 * time.Second)
		if buffered != 0 || totalDrained != totalSent {
			t.Fatalf("trial %d: byte mismatch drained=%d sent=%d remaining=%d",
				trial, totalDrained, totalSent, buffered)
		}
	}
}

// TestPBTNativeConnQueueOrderingAndPendingEnd exercises randomized interleavings
// of control messages, PCM chunks, TtsOpEnd on full/non-full queues, frames,
// and drainPCM(), asserting strict FIFO PCM->End ordering, control priority,
// and zero dropped TtsOpEnd markers.
func TestPBTNativeConnQueueOrderingAndPendingEnd(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x99887766, 0x11223344))

	for trial := range 300 {
		capPCM := 1 + rng.IntN(8)
		nc := &nativeConn{
			ctrlOut:     make(chan outMsg, 32),
			pcmOut:      make(chan outMsg, capPCM),
			endNotify:   make(chan struct{}, 1),
			frameNotify: make(chan struct{}, 1),
		}
		var expectedCtrl []byte
		var expectedPCM []byte
		var expectedEnd []byte
		var hasFrame bool
		var lastFrame byte

		var gotCtrl []byte
		var gotPCM []byte
		var gotEnds [][]byte

		steps := 20 + rng.IntN(60)
		for step := range steps {
			switch rng.IntN(6) {
			case 0: // enqueue control
				id := byte(step & 0xff)
				if nc.enqueueCtrl(proto.MsgPing, []byte{id}) {
					expectedCtrl = append(expectedCtrl, id)
				}
			case 1: // enqueue PCM (only when no pending end is open)
				if expectedEnd != nil {
					continue
				}
				id := byte(step & 0xff)
				if nc.enqueuePCM([]byte{id}) {
					expectedPCM = append(expectedPCM, id)
				}
			case 2: // enqueue ordered end (must never drop!)
				if expectedEnd != nil {
					continue
				}
				payload := proto.ProtoTTSCtrl{Op: proto.TtsOpEnd, AudioID: uint64(step + 1)}.Encode()
				if !nc.enqueueOrderedEnd(proto.MsgTTSCtrl, payload) {
					t.Fatalf("trial %d step %d: enqueueOrderedEnd dropped on open conn", trial, step)
				}
				expectedEnd = payload
			case 3: // enqueue frame (newest wins)
				id := byte(step & 0xff)
				nc.enqueueFrame([]byte{id})
				hasFrame = true
				lastFrame = id
			case 4: // stop/drain playback queue
				nc.drainPCM()
				expectedPCM = nil
				expectedEnd = nil
			case 5: // writeLoop pops one message
				msg, _, ok := nc.nextMsg()
				if !ok {
					if len(expectedCtrl) > 0 || len(expectedPCM) > 0 || expectedEnd != nil || hasFrame {
						t.Fatalf("trial %d step %d: nextMsg empty while work pending (ctrl=%d pcm=%d end=%v frame=%v)",
							trial, step, len(expectedCtrl), len(expectedPCM), expectedEnd != nil, hasFrame)
					}
					continue
				}
				switch msg.msgType {
				case proto.MsgPing:
					if len(expectedCtrl) == 0 || msg.payload[0] != expectedCtrl[0] {
						t.Fatalf("trial %d: ctrl order mismatch got=%v want=%v", trial, msg.payload, expectedCtrl)
					}
					gotCtrl = append(gotCtrl, expectedCtrl[0])
					expectedCtrl = expectedCtrl[1:]
				case proto.MsgTTSPCM:
					if len(expectedCtrl) > 0 {
						t.Fatalf("trial %d: PCM dequeued ahead of ctrl", trial)
					}
					if len(expectedPCM) == 0 || msg.payload[0] != expectedPCM[0] {
						t.Fatalf("trial %d: PCM order mismatch got=%v want=%v", trial, msg.payload, expectedPCM)
					}
					gotPCM = append(gotPCM, expectedPCM[0])
					expectedPCM = expectedPCM[1:]
				case proto.MsgTTSCtrl:
					if len(expectedCtrl) > 0 {
						t.Fatalf("trial %d: TtsOpEnd dequeued ahead of ctrl", trial)
					}
					if len(expectedPCM) > 0 {
						t.Fatalf("trial %d: TtsOpEnd dequeued ahead of %d queued PCM packets", trial, len(expectedPCM))
					}
					if !bytes.Equal(msg.payload, expectedEnd) {
						t.Fatalf("trial %d: TtsOpEnd payload mismatch", trial)
					}
					gotEnds = append(gotEnds, msg.payload)
					expectedEnd = nil
				case proto.MsgFrame:
					if len(expectedCtrl) > 0 || len(expectedPCM) > 0 || expectedEnd != nil {
						t.Fatalf("trial %d: frame dequeued ahead of ctrl/pcm/end", trial)
					}
					if !hasFrame || msg.payload[0] != lastFrame {
						t.Fatalf("trial %d: stale frame got=%v want=%d", trial, msg.payload, lastFrame)
					}
					hasFrame = false
				}
			}
		}
		// Drain remaining messages and confirm every expected ctrl/PCM/End arrives.
		for {
			msg, _, ok := nc.nextMsg()
			if !ok {
				break
			}
			switch msg.msgType {
			case proto.MsgPing:
				if len(expectedCtrl) == 0 || msg.payload[0] != expectedCtrl[0] {
					t.Fatalf("trial %d drain: ctrl mismatch", trial)
				}
				expectedCtrl = expectedCtrl[1:]
			case proto.MsgTTSPCM:
				if len(expectedPCM) == 0 || msg.payload[0] != expectedPCM[0] {
					t.Fatalf("trial %d drain: PCM mismatch", trial)
				}
				expectedPCM = expectedPCM[1:]
			case proto.MsgTTSCtrl:
				if len(expectedPCM) > 0 {
					t.Fatalf("trial %d drain: TtsOpEnd arrived before %d PCM packets", trial, len(expectedPCM))
				}
				if !bytes.Equal(msg.payload, expectedEnd) {
					t.Fatalf("trial %d drain: TtsOpEnd mismatch", trial)
				}
				expectedEnd = nil
			case proto.MsgFrame:
				hasFrame = false
			}
		}
		if len(expectedCtrl) != 0 || len(expectedPCM) != 0 || expectedEnd != nil || hasFrame {
			t.Fatalf("trial %d: undelivered messages ctrl=%d pcm=%d end=%v frame=%v (delivered ctrl=%d pcm=%d ends=%d)",
				trial, len(expectedCtrl), len(expectedPCM), expectedEnd != nil, hasFrame, len(gotCtrl), len(gotPCM), len(gotEnds))
		}
	}
}

// TestPBTClipCacheInvariants verifies LRU accounting, size bounds, and pin
// retention across random Put/Get sequences.
func TestPBTClipCacheInvariants(t *testing.T) {
	rng := rand.New(rand.NewPCG(0xdeadbeef, 0xcafebabe))

	for trial := range 200 {
		maxBytes := 256 + rng.IntN(2048)
		cache := newClipCache(maxBytes)
		pinned := make(map[string]bool)

		for range 80 {
			key := fmt.Sprintf("k%d", rng.IntN(16))
			if rng.IntN(3) == 0 {
				pcm, ok := cache.Get(key)
				if ok && len(pcm) == 0 {
					t.Fatalf("trial %d: cached empty PCM for %s", trial, key)
				}
				if pinned[key] && !ok {
					t.Fatalf("trial %d: pinned key %s was evicted", trial, key)
				}
			} else {
				size := 1 + rng.IntN(maxBytes+128)
				pin := rng.IntN(5) == 0
				pcm := bytes.Repeat([]byte{byte(size & 0xff)}, size)
				cache.Put(key, pcm, pin)
				if pin && size <= maxBytes {
					pinned[key] = true
				}
			}

			// Verify internal structural invariants after every operation.
			cache.mu.Lock()
			if len(cache.items) != cache.order.Len() {
				t.Fatalf("trial %d: map len %d != list len %d", trial, len(cache.items), cache.order.Len())
			}
			sum := 0
			unpinned := 0
			for el := cache.order.Front(); el != nil; el = el.Next() {
				e := el.Value.(*clipEntry)
				sum += len(e.pcm)
				if !e.pinned {
					unpinned++
				}
			}
			if sum != cache.size {
				t.Fatalf("trial %d: accounted size %d != actual sum %d", trial, cache.size, sum)
			}
			if cache.size > cache.max && unpinned > 0 {
				t.Fatalf("trial %d: size %d > max %d with %d unpinned entries remaining",
					trial, cache.size, cache.max, unpinned)
			}
			cache.mu.Unlock()
		}
	}
}

// TestPBTEndpointPolicyTerminationAndFloor verifies that arbitrary audio energy
// and VAD envelopes always terminate within endpointLimit, never produce NaN or
// negative room floors, and commit continuous monologues by endpointMonologue.
func TestPBTEndpointPolicyTerminationAndFloor(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x42424242, 0x13371337))

	for trial := range 300 {
		var p endpointPolicy
		mode := rng.IntN(4) // 0=pure silence, 1=continuous monologue, 2=speech+pause, 3=random bursts
		stopped := false
		var stopDecision decision
		var stopAt time.Duration

		for step := 1; step <= int(endpointLimit/endpointFrame)+5; step++ {
			at := time.Duration(step) * endpointFrame
			var vad bool
			var rms float64
			switch mode {
			case 0:
				vad = false
				rms = float64(rng.IntN(50))
			case 1:
				vad = true
				rms = 1500 + float64(rng.IntN(1000))
			case 2:
				if at < 2*time.Second {
					vad = true
					rms = 1200 + float64(rng.IntN(600))
				} else {
					vad = false
					rms = float64(rng.IntN(30))
				}
			default:
				vad = rng.IntN(2) == 0
				rms = float64(rng.IntN(3000))
			}

			p.observeEnergy(at, vad, rms)
			if p.gate.floor < 0 || math.IsNaN(p.gate.floor) || math.IsInf(p.gate.floor, 0) {
				t.Fatalf("trial %d: invalid noise floor %v", trial, p.gate.floor)
			}
			if p.gate.stay() > p.gate.enter() {
				t.Fatalf("trial %d: stay threshold %v > enter threshold %v", trial, p.gate.stay(), p.gate.enter())
			}
			if step%12 == 0 && p.voiced {
				p.observeProgress("hello there friend")
			}
			st := rng.Float32()
			dec := p.classify(at, endpointCap, endpointLimit, st)
			if dec.stops() {
				stopped = true
				stopDecision = dec
				stopAt = at
				break
			}
		}
		if !stopped {
			t.Fatalf("trial %d (mode=%d): endpointPolicy never terminated within %s", trial, mode, endpointLimit)
		}
		switch mode {
		case 0:
			if stopDecision != decisionDiscardIdle {
				t.Fatalf("trial %d: pure silence ended with %v, want decisionDiscardIdle", trial, stopDecision)
			}
			if stopAt > endpointIdle+endpointFrame {
				t.Fatalf("trial %d: pure silence took %s > %s", trial, stopAt, endpointIdle)
			}
		case 1:
			if stopDecision != decisionCommitMonologue {
				t.Fatalf("trial %d: monologue ended with %v, want decisionCommitMonologue", trial, stopDecision)
			}
			if stopAt > endpointMonologue+2*endpointFrame {
				t.Fatalf("trial %d: monologue took %s > %s", trial, stopAt, endpointMonologue)
			}
		case 2:
			if stopDecision.discards() {
				t.Fatalf("trial %d: valid speech+pause was discarded (%v)", trial, stopDecision)
			}
		}
	}
}

// TestPBTInspectTranscriptEquivalence fuzzes inspectTranscript and
// isFillerTranscript across 2,000 randomized transcripts containing fillers,
// contractions, punctuation, >32-byte words, and Unicode, verifying exact
// filler agreement and structural invariants.
func TestPBTInspectTranscriptEquivalence(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x494e5350, 0x45435431))
	tokens := []string{
		"uh", "um", "umm", "er", "erm", "ah", "eh", "oh", "hm", "hmm", "mm", "mmm",
		"mhm", "huh", "uh-huh", "mm-hmm", "UH", "Um", "MM-HMM",
		"and", "but", "the", "with", "because", "would", "can", "to",
		"hello", "world", "don't", "can't", "it's", "o'clock", "well-known",
		"über", "café", "naïve", "日本語", "🦊", "123", "42nd",
		strings.Repeat("a", 31),
		strings.Repeat("b", 32),
		strings.Repeat("c", 48),
		"uh" + strings.Repeat("x", 36),
		strings.Repeat("é", 20), // 40 bytes, exercises multi-byte truncation at buf[32]
	}
	seps := []string{" ", "  ", "\t", "\n", ", ", ". ", "? ", "! ", " — ", "; ", ": ", "... "}
	trailers := []string{"", " ", "  \t\n", ",", ", ", ".", ". ", "?", "!", "...", " —"}

	for trial := range 2000 {
		var b strings.Builder
		if rng.IntN(4) == 0 {
			b.WriteString(seps[rng.IntN(len(seps))])
		}
		nTok := rng.IntN(10)
		for i := range nTok {
			if i > 0 {
				b.WriteString(seps[rng.IntN(len(seps))])
			}
			b.WriteString(tokens[rng.IntN(len(tokens))])
		}
		b.WriteString(trailers[rng.IntN(len(trailers))])
		s := b.String()

		words, fillerOnly, incomplete := inspectTranscript(s)
		gotFiller := isFillerTranscript(s)

		if fillerOnly != gotFiller {
			t.Fatalf("trial %d: inspectTranscript(%q) fillerOnly=%v != isFillerTranscript=%v (words=%d, incomplete=%v)",
				trial, s, fillerOnly, gotFiller, words, incomplete)
		}
		if words < 0 || words > len(s) {
			t.Fatalf("trial %d: words=%d out of bounds for len=%d (%q)", trial, words, len(s), s)
		}
		if fillerOnly {
			if words != 0 || incomplete {
				t.Fatalf("trial %d: fillerOnly=true must return words=0, incomplete=false; got words=%d incomplete=%v (%q)",
					trial, words, incomplete, s)
			}
		} else {
			if words <= 0 {
				t.Fatalf("trial %d: fillerOnly=false must return words > 0; got %d (%q)", trial, words, s)
			}
			trimmed := strings.TrimRight(s, " \t\n\r")
			if strings.HasSuffix(trimmed, ",") && !incomplete {
				t.Fatalf("trial %d: trailing comma with non-filler transcript must set incomplete=true (%q)", trial, s)
			}
		}
	}

	// Deterministic edge cases: pure punctuation, empty, >2 fillers, contractions.
	if w, f, inc := inspectTranscript(""); w != 0 || !f || inc {
		t.Fatalf("empty = (%d,%v,%v)", w, f, inc)
	}
	if w, f, inc := inspectTranscript("... !!! ???"); w != 0 || !f || inc {
		t.Fatalf("punct-only = (%d,%v,%v)", w, f, inc)
	}
	if w, f, inc := inspectTranscript("uh um er"); w != 3 || f || !inc {
		t.Fatalf("3 fillers = (%d,%v,%v), want (3,false,true)", w, f, inc)
	}
	if isFillerTranscript("uh um er") {
		t.Fatal("isFillerTranscript(3 fillers) = true, want false")
	}
}

// fastPBTFakeTTS returns a valid 16 kHz sine clip immediately with zero delay.
type fastPBTFakeTTS struct {
	clip []float32
}

func newFastPBTFakeTTS() *fastPBTFakeTTS {
	clip := make([]float32, 320) // 20 ms at 16 kHz
	for i := range clip {
		clip[i] = float32(0.4 * math.Sin(2*math.Pi*440*float64(i)/sampleRate))
	}
	return &fastPBTFakeTTS{clip: clip}
}

func (f *fastPBTFakeTTS) Generate(context.Context, string, audio.Voice) ([]float32, int, error) {
	return f.clip, sampleRate, nil
}

func (f *fastPBTFakeTTS) Close() {}

// TestPBTPlaybackStateMachine fuzzes interleaved TTS, PCM (tune), ephemeral
// filler/preview, stop, capture-interruption, and firmware ack sequences on
// Terminal.handle, asserting single-stream wire ownership, deferred-TTS safety,
// and exactly-once playback.done settlement for every started stream.
func TestPBTPlaybackStateMachine(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x504c4159, 0x4241434b))
	fakeTTS := newFastPBTFakeTTS()
	shortPCM := make([]byte, 640) // 20 ms at 16 kHz -> 1 chunk, no pacing sleep
	for i := 0; i < len(shortPCM); i += 2 {
		le.PutUint16(shortPCM[i:], uint16(int16(4000)))
	}

	for trial := range 120 {
		e := &Edge{
			models: &Models{tts: fakeTTS},
			brains: make(map[*ipcClient]struct{}),
			done:   make(chan struct{}),
			logf:   func(string, ...any) {},
		}
		brain := &ipcClient{
			e:    e,
			out:  make(chan []byte, 512),
			done: make(chan struct{}),
		}
		e.addBrain(brain)

		term := &Terminal{
			info:  terminalInfo{id: fmt.Sprintf("pbt-%d", trial)},
			deps:  terminalDeps{e: e},
			cache: newClipCache(1 << 20),
			life: terminalLife{
				events: make(chan termEvent, 256),
				done:   make(chan struct{}),
			},
		}
		nc := &nativeConn{
			ctrlOut:     make(chan outMsg, 256),
			pcmOut:      make(chan outMsg, 256),
			endNotify:   make(chan struct{}, 1),
			frameNotify: make(chan struct{}, 1),
		}
		term.conn.native.Store(nc)

		wireOwner := uint64(0)
		started := make(map[uint64]bool)
		everDeferred := make(map[uint64]bool)
		doneCount := make(map[uint64]int)
		var allSeenIDs []uint64
		startedDoneChans := make(map[<-chan struct{}]bool)
		trackActiveDone := func() {
			if term.playback.tts != nil && term.playback.tts.started {
				startedDoneChans[term.playback.tts.done] = true
			}
			if term.playback.pcm != nil {
				startedDoneChans[term.playback.pcm.done] = true
			}
		}

		drainWireAndEvents := func(step int) {
			// Process any ready actor events emitted by background stream goroutines.
			for {
				select {
				case ev := <-term.life.events:
					term.handle(ev)
				default:
					goto drainedEvents
				}
			}
		drainedEvents:
			for {
				msg, _, ok := nc.nextMsg()
				if !ok {
					break
				}
				if msg.msgType != proto.MsgTTSCtrl {
					continue
				}
				c, ok := proto.DecodeProtoTTSCtrl(msg.payload)
				if !ok {
					t.Fatalf("trial %d step %d: bad TTSCtrl payload", trial, step)
				}
				switch c.Op {
				case proto.TtsOpStart:
					if wireOwner != 0 {
						t.Fatalf("trial %d step %d: TtsOpStart(%d) while stream %d still owns wire",
							trial, step, c.AudioID, wireOwner)
					}
					if started[c.AudioID] {
						t.Fatalf("trial %d step %d: duplicate TtsOpStart for stream %d", trial, step, c.AudioID)
					}
					wireOwner = c.AudioID
					started[c.AudioID] = true
					allSeenIDs = append(allSeenIDs, c.AudioID)
				case proto.TtsOpEnd:
					if wireOwner != c.AudioID {
						t.Fatalf("trial %d step %d: TtsOpEnd(%d) but wireOwner=%d", trial, step, c.AudioID, wireOwner)
					}
				case proto.TtsOpStop:
					if wireOwner == c.AudioID {
						wireOwner = 0
					}
				}
			}
			for {
				select {
				case raw := <-brain.out:
					var ev map[string]any
					if err := json.Unmarshal(raw, &ev); err != nil {
						t.Fatalf("trial %d step %d: unmarshal brain event: %v", trial, step, err)
					}
					if ev["type"] != "playback.done" {
						continue
					}
					sid := uint64(ev["stream_id"].(float64))
					if !started[sid] {
						t.Fatalf("trial %d step %d: playback.done for unstarted stream %d (deferred=%v)",
							trial, step, sid, everDeferred[sid])
					}
					doneCount[sid]++
					if doneCount[sid] > 1 {
						t.Fatalf("trial %d step %d: duplicate playback.done (%d) for stream %d",
							trial, step, doneCount[sid], sid)
					}
				default:
					return
				}
			}
		}

		checkInvariants := func(step int) {
			if term.playback.tts != nil && term.playback.pcm != nil && term.playback.tts.started {
				t.Fatalf("trial %d step %d: both tts (%d) and pcm (%d) started concurrently",
					trial, step, term.playback.tts.id, term.playback.pcm.id)
			}
			if term.playback.heldDone != 0 && term.playback.tts == nil && term.playback.awaitAck == 0 {
				t.Fatalf("trial %d step %d: orphaned heldDone=%d with no active TTS or awaitAck",
					trial, step, term.playback.heldDone)
			}
		}

		waitStreamDone := func(ch <-chan struct{}, step int) {
			select {
			case <-ch:
			case <-time.After(2 * time.Second):
				t.Fatalf("trial %d step %d: background playback goroutine hung", trial, step)
			}
		}

		steps := 20 + rng.IntN(25)
		for step := range steps {
			drainWireAndEvents(step)
			checkInvariants(step)

			switch rng.IntN(8) {
			case 0: // Start TTS at any state (preempts active/awaited TTS, or defers/replaces behind active PCM).
				id := e.nextStream()
				term.handle(termEvent{
					kind: evSpeakStart,
					c:    &ipcCommand{StreamID: id, Voice: audio.DefaultVoice},
				})
				if term.playback.tts != nil {
					if !term.playback.tts.started {
						everDeferred[id] = true
					}
					term.handle(termEvent{kind: evSpeakChunk, c: &ipcCommand{Text: fmt.Sprintf("word %d", step)}})
					if rng.IntN(3) != 0 {
						term.handle(termEvent{kind: evSpeakEnd})
					}
				}
			case 1: // Start short PCM stream at any state (preempts active/awaited TTS or PCM).
				id := e.nextStream()
				term.handle(termEvent{kind: evPlayTune, streamID: id, data: shortPCM})
			case 2: // Let active background stream finish producing so ev*StreamDone arrives.
				if term.playback.pcm != nil {
					waitStreamDone(term.playback.pcm.done, step)
				} else if term.playback.tts != nil && term.playback.tts.started {
					term.handle(termEvent{kind: evSpeakEnd})
					waitStreamDone(term.playback.tts.done, step)
				}
			case 3: // Ack awaited stream (optionally with capture interrupting deferred TTS).
				if term.playback.awaitAck == 0 {
					continue
				}
				id := term.playback.awaitAck
				aborted := byte(rng.IntN(2))
				var capGuard *captureState
				if term.playback.awaitPCM && term.playback.tts != nil && !term.playback.tts.started && rng.IntN(3) == 0 {
					capGuard = &captureState{}
					term.capture.active.Store(capGuard)
				}
				if wireOwner == id {
					wireOwner = 0
				}
				term.handle(termEvent{kind: evTTSAck, ack: proto.ProtoTTSAck{Aborted: aborted, AudioID: id}})
				if capGuard != nil {
					term.capture.active.Store(nil)
				}
			case 4: // Firmware mid-stream abort ack for running PCM or started TTS.
				if term.playback.pcm != nil {
					id := term.playback.pcm.id
					doneCh := term.playback.pcm.done
					if wireOwner == id {
						wireOwner = 0
					}
					term.handle(termEvent{kind: evTTSAck, ack: proto.ProtoTTSAck{Aborted: 1, AudioID: id}})
					waitStreamDone(doneCh, step)
				} else if term.playback.tts != nil && term.playback.tts.started {
					id := term.playback.tts.id
					doneCh := term.playback.tts.done
					if wireOwner == id {
						wireOwner = 0
					}
					term.handle(termEvent{kind: evTTSAck, ack: proto.ProtoTTSAck{Aborted: 1, AudioID: id}})
					waitStreamDone(doneCh, step)
				}
			case 5: // Stale or unknown ack must be ignored cleanly.
				var staleID uint64
				if len(allSeenIDs) > 0 && rng.IntN(2) == 0 {
					cand := allSeenIDs[rng.IntN(len(allSeenIDs))]
					if doneCount[cand] > 0 {
						staleID = cand
					}
				}
				if staleID == 0 {
					staleID = 900000 + uint64(rng.IntN(1000))
				}
				term.handle(termEvent{kind: evTTSAck, ack: proto.ProtoTTSAck{Aborted: byte(rng.IntN(2)), AudioID: staleID}})
			case 6: // Stop audio at any state.
				term.handle(termEvent{kind: evStopAudio})
				wireOwner = 0
			case 7: // Ephemeral filler/preview (stops active stream first; exercises cached + uncached).
				kind := evFiller
				if rng.IntN(2) == 0 {
					kind = evPreview
				}
				term.handle(termEvent{kind: kind, c: &ipcCommand{Voice: audio.DefaultVoice}})
			}

			trackActiveDone()
			drainWireAndEvents(step)
			trackActiveDone()
			checkInvariants(step)
		}

		// Settle everything cleanly at the end of the trial.
		if rng.IntN(2) == 0 {
			term.handle(termEvent{kind: evStopAudio})
			wireOwner = 0
		} else {
			for guard := 0; guard < 8 && (term.playback.pcm != nil || term.playback.tts != nil || term.playback.awaitAck != 0); guard++ {
				if term.playback.pcm != nil {
					waitStreamDone(term.playback.pcm.done, 900+guard)
				} else if term.playback.tts != nil && term.playback.tts.started {
					term.handle(termEvent{kind: evSpeakEnd})
					waitStreamDone(term.playback.tts.done, 900+guard)
				}
				drainWireAndEvents(900 + guard)
				if term.playback.awaitAck != 0 {
					id := term.playback.awaitAck
					if wireOwner == id {
						wireOwner = 0
					}
					term.handle(termEvent{kind: evTTSAck, ack: proto.ProtoTTSAck{AudioID: id}})
					trackActiveDone()
					drainWireAndEvents(900 + guard)
				}
			}
		}

		for ch := range startedDoneChans {
			waitStreamDone(ch, 998)
		}
		if term.playback.tts != nil || term.playback.pcm != nil || term.playback.awaitAck != 0 || term.playback.heldDone != 0 {
			t.Fatalf("trial %d: unsettled playback state tts=%v pcm=%v awaitAck=%d heldDone=%d",
				trial, term.playback.tts != nil, term.playback.pcm != nil, term.playback.awaitAck, term.playback.heldDone)
		}
		drainWireAndEvents(999)

		if term.screen.mode != modeIdle {
			t.Fatalf("trial %d: final mode = %s, want idle", trial, term.screen.mode)
		}
		for sid := range started {
			if doneCount[sid] != 1 {
				t.Fatalf("trial %d: started stream %d settled %d times, want 1", trial, sid, doneCount[sid])
			}
		}
		for sid := range everDeferred {
			if !started[sid] && doneCount[sid] != 0 {
				t.Fatalf("trial %d: unstarted deferred stream %d settled %d times, want 0", trial, sid, doneCount[sid])
			}
		}
		close(term.life.done)
		close(brain.done)
	}
}

// TestCommitWaitsForRecEndBeforeEmittingAndTTS guards against the fast-path /
// speculated-turn race where TtsOpStart reached the ESP32 before the board
// finished closing its recording session (causing media_tts_start to abort).
func TestCommitWaitsForRecEndBeforeEmittingAndTTS(t *testing.T) {
	e := &Edge{
		models: &Models{tts: newFastPBTFakeTTS()},
		brains: make(map[*ipcClient]struct{}),
		done:   make(chan struct{}),
		logf:   func(string, ...any) {},
	}
	brain := &ipcClient{e: e, out: make(chan []byte, 32), done: make(chan struct{})}
	e.addBrain(brain)

	nc := &nativeConn{
		ctrlOut:     make(chan outMsg, 64),
		pcmOut:      make(chan outMsg, 64),
		endNotify:   make(chan struct{}, 1),
		frameNotify: make(chan struct{}, 1),
	}
	term := &Terminal{
		deps: terminalDeps{e: e},
		info: terminalInfo{id: "board-rec-race"},
		life: terminalLife{
			events: make(chan termEvent, 32),
			done:   make(chan struct{}),
		},
		cache: newClipCache(1 << 20),
	}
	term.conn.native.Store(nc)
	defer close(term.life.done)
	defer close(brain.done)

	// Case 1: commit() sends RecOpStop first and waits for MsgRecEnd before emitting turn.commit.
	capState := newCapture(term, 5*time.Second)
	capState.session = 7
	term.capture.pending.Store(capState)
	term.capture.active.Store(capState)

	commitDone := make(chan struct{})
	go func() {
		defer close(commitDone)
		u := &utterance{pcm: make([]byte, 3200)}
		capState.commit(u, "what time is it", true, nil, time.Now(), 1, 1)
	}()

	// RecOpStop must be sent promptly, before turn.commit is emitted.
	var gotStop bool
	deadline := time.Now().Add(time.Second)
	for !gotStop && time.Now().Before(deadline) {
		if msg, _, ok := nc.nextMsg(); ok && msg.msgType == proto.MsgRecCtrl && len(msg.payload) >= 1 && msg.payload[0] == proto.RecOpStop {
			gotStop = true
			break
		}
		time.Sleep(time.Millisecond)
	}
	if !gotStop {
		t.Fatal("expected RecOpStop before turn.commit")
	}
	select {
	case raw := <-brain.out:
		t.Fatalf("turn.commit emitted before MsgRecEnd: %s", raw)
	case <-time.After(25 * time.Millisecond):
	}

	// Once the board reports MsgRecEnd, turn.commit fires immediately.
	term.noteBoardRecEnd(capState.session)
	select {
	case raw := <-brain.out:
		if !strings.Contains(string(raw), `"turn.commit"`) {
			t.Fatalf("expected turn.commit, got %s", raw)
		}
	case <-time.After(time.Second):
		t.Fatal("turn.commit did not fire after MsgRecEnd")
	}
	<-commitDone

	// Case 2: startTTS() also waits for a fresh unacknowledged RecOpStop.
	term.noteCaptureStop(8)
	ttsStarted := make(chan struct{})
	go func() {
		defer close(ttsStarted)
		s := newTTSStream(term, 99, term.voice("eve"))
		term.startTTS(s)
		s.cancel()
	}()
	time.Sleep(25 * time.Millisecond)
	if msg, _, ok := nc.nextMsg(); ok && msg.msgType == proto.MsgTTSCtrl {
		t.Fatal("TtsOpStart sent before MsgRecEnd")
	}
	term.noteBoardRecEnd(8)
	<-ttsStarted
	msg, _, ok := nc.nextMsg()
	if !ok || msg.msgType != proto.MsgTTSCtrl {
		t.Fatalf("expected TtsOpStart after MsgRecEnd, got ok=%v type=%v", ok, msg.msgType)
	}
}
