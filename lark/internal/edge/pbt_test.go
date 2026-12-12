package edge

import (
	"bytes"
	"context"
	"fmt"
	"math"
	"math/rand/v2"
	"testing"
	"time"

	proto "lark/internal/proto"
)

// TestPBTTTSPacerRespectsBoardRingBuffer models the ESP32's 12 s ring buffer
// (TTS_BUFFER_MS = 12000 -> 384,000 bytes at 16 kHz s16le) draining in real
// time while Supertonic generates arbitrarily long multi-sentence bursts with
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
				p.observeProgress(at, "hello there friend")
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
