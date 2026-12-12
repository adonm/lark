package proto

import (
	"bytes"
	"math/rand/v2"
	"testing"
)

func randASCII(rng *rand.Rand, maxLen int) string {
	n := rng.IntN(maxLen + 1)
	b := make([]byte, n)
	for i := range b {
		b[i] = byte('a' + rng.IntN(26))
	}
	return string(b)
}

// TestPBTWireRoundTrip verifies every structured control message round-trips
// losslessly through Pack + ReadFrame + Decode.
func TestPBTWireRoundTrip(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x70726f74, 0x6f746573))

	for trial := range 300 {
		var token [ResumeTokenLen]byte
		for i := range token {
			token[i] = byte(rng.IntN(256))
		}
		hello := TerminalHello{
			ProtoVersion:   ProtoVersion1,
			Kind:           byte(rng.IntN(4)),
			CapsMask:       rng.Uint32(),
			DisplayFormats: byte(rng.IntN(256)),
			FrameCodecs:    byte(rng.IntN(256)),
			Width:          uint16(rng.IntN(1024)),
			Height:         uint16(rng.IntN(1024)),
			Shape:          byte(rng.IntN(3)),
			Flags:          byte(rng.IntN(256)),
			UdpPort:        uint16(rng.IntN(65536)),
			TerminalID:     randASCII(rng, 24),
			CompanionID:    randASCII(rng, 24),
			Board:          randASCII(rng, 16),
			Firmware:       randASCII(rng, 16),
			Token:          randASCII(rng, 32),
		}
		seq := uint16(rng.IntN(65536))
		pkt := Pack(MsgHello, seq, hello.Encode())
		mt, gotSeq, payload, err := ReadFrame(bytes.NewReader(pkt))
		if err != nil || mt != MsgHello || gotSeq != seq {
			t.Fatalf("trial %d: ReadFrame(Hello) = (%d, %d, %v)", trial, mt, gotSeq, err)
		}
		gotHello, ok := DecodeTerminalHello(payload)
		if !ok || gotHello != hello {
			t.Fatalf("trial %d: Hello round-trip mismatch\ngot:  %+v\nwant: %+v", trial, gotHello, hello)
		}

		resume := TerminalResume{
			ProtoVersion: ProtoVersion1,
			ResumeToken:  token,
			TerminalID:   randASCII(rng, 24),
		}
		gotResume, ok := DecodeTerminalResume(resume.Encode())
		if !ok || gotResume != resume {
			t.Fatalf("trial %d: Resume round-trip mismatch", trial)
		}

		ttsCtrl := ProtoTTSCtrl{Op: byte(rng.IntN(4)), AudioID: rng.Uint64()}
		if got, ok := DecodeProtoTTSCtrl(ttsCtrl.Encode()); !ok || got != ttsCtrl {
			t.Fatalf("trial %d: TTSCtrl round-trip mismatch", trial)
		}

		ttsAck := ProtoTTSAck{Aborted: byte(rng.IntN(2)), AudioID: rng.Uint64()}
		if got, ok := DecodeProtoTTSAck(ttsAck.Encode()); !ok || got != ttsAck {
			t.Fatalf("trial %d: TTSAck round-trip mismatch", trial)
		}

		ptr := ProtoPointer{
			Kind:  byte(rng.IntN(4)),
			X:     uint16(rng.IntN(500)),
			Y:     uint16(rng.IntN(500)),
			RevLo: uint16(rng.IntN(65536)),
		}
		if got, ok := DecodeProtoPointer(ptr.Encode()); !ok || got != ptr {
			t.Fatalf("trial %d: Pointer round-trip mismatch", trial)
		}

		tel := ProtoTelemetry{
			WifiRssi:   int16(-100 + rng.IntN(100)),
			BatteryPct: int16(-1 + rng.IntN(102)),
			Charging:   byte(rng.IntN(2)),
			CpuPct:     byte(rng.IntN(101)),
			Flags:      byte(rng.IntN(256)),
			FreeHeap:   rng.Uint32(),
			UptimeS:    rng.Uint32(),
		}
		if got, ok := DecodeProtoTelemetry(tel.Encode()); !ok || got != tel {
			t.Fatalf("trial %d: Telemetry round-trip mismatch", trial)
		}
	}
}

// TestPBTWireDecodersNeverPanicOnArbitraryBytes feeds 2,000 random and
// truncated payloads into every decoder and ReadFrame.
func TestPBTWireDecodersNeverPanicOnArbitraryBytes(t *testing.T) {
	rng := rand.New(rand.NewPCG(0xbaadf00d, 0xfeedface))

	for range 2000 {
		n := rng.IntN(128)
		buf := make([]byte, n)
		for i := range buf {
			buf[i] = byte(rng.IntN(256))
		}
		_, _ = DecodeTerminalHello(buf)
		_, _ = DecodeTerminalResume(buf)
		_, _ = DecodeProtoTelemetry(buf)
		_, _ = DecodeProtoPointer(buf)
		_, _ = DecodeProtoRecStart(buf)
		_, _ = DecodeProtoRecEnd(buf)
		_, _ = DecodeProtoTTSAck(buf)
		_, _ = DecodeProtoWelcome(buf)
		_, _ = DecodeProtoTTSCtrl(buf)
		_, _, _, _ = ReadFrame(bytes.NewReader(buf))
	}
}
