package proto

import (
	"bytes"
	"encoding/binary"
	"go/ast"
	"go/parser"
	"go/token"
	"math/rand/v2"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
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

func parseCProtoFixtures(t *testing.T, src string) (arrays map[string][]byte, lengths map[string]int, defines map[string]string) {
	t.Helper()
	arrays = make(map[string][]byte)
	lengths = make(map[string]int)
	defines = make(map[string]string)

	arrRe := regexp.MustCompile(`(?s)static const uint8_t proto_fixture_([a-z0-9_]+)\[\]\s*=\s*\{([^}]*)\};`)
	hexRe := regexp.MustCompile(`0x([0-9A-Fa-f]{2})`)
	for _, m := range arrRe.FindAllStringSubmatch(src, -1) {
		name := m[1]
		var data []byte
		for _, hm := range hexRe.FindAllStringSubmatch(m[2], -1) {
			v, err := strconv.ParseUint(hm[1], 16, 8)
			if err != nil {
				t.Fatalf("bad hex byte %q in %s: %v", hm[0], name, err)
			}
			data = append(data, byte(v))
		}
		arrays[name] = data
	}

	lenRe := regexp.MustCompile(`enum\s*\{\s*PROTO_FIXTURE_([A-Z0-9_]+)_LEN\s*=\s*(\d+)\s*\};`)
	for _, m := range lenRe.FindAllStringSubmatch(src, -1) {
		n, err := strconv.Atoi(m[2])
		if err != nil {
			t.Fatalf("bad fixture len %q: %v", m[0], err)
		}
		lengths[strings.ToLower(m[1])] = n
	}

	defRe := regexp.MustCompile(`(?m)^#define\s+(FIXTURE_[A-Z0-9_]+)\s+(.+?)\s*$`)
	for _, m := range defRe.FindAllStringSubmatch(src, -1) {
		defines[m[1]] = m[2]
	}
	return arrays, lengths, defines
}

func mustDefInt(t *testing.T, defs map[string]string, key string) int64 {
	t.Helper()
	raw, ok := defs[key]
	if !ok {
		t.Fatalf("missing #define %s", key)
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		t.Fatalf("parse #define %s=%q: %v", key, raw, err)
	}
	return v
}

func mustDefString(t *testing.T, defs map[string]string, key string) string {
	t.Helper()
	raw, ok := defs[key]
	if !ok {
		t.Fatalf("missing #define %s", key)
	}
	s, err := strconv.Unquote(raw)
	if err != nil {
		t.Fatalf("unquote #define %s=%q: %v", key, raw, err)
	}
	return s
}

// TestPBTProtoFixturesExactMatch parses every proto_fixture_*[] byte array
// from firmware/tests/testdata/proto_fixtures.h and asserts exact byte-for-byte
// Go decode/re-encode (and Go->C encode) parity.
func TestPBTProtoFixturesExactMatch(t *testing.T) {
	path := filepath.Join("..", "..", "..", "firmware", "tests", "testdata", "proto_fixtures.h")
	rawBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	arrays, lengths, defs := parseCProtoFixtures(t, string(rawBytes))
	if len(arrays) == 0 {
		t.Fatalf("no proto_fixture_* arrays parsed from %s", path)
	}

	checked := make(map[string]bool, len(arrays))
	for name, want := range arrays {
		if wantLen, ok := lengths[name]; !ok || wantLen != len(want) {
			t.Fatalf("fixture %s: parsed %d bytes, enum len=%d (ok=%v)", name, len(want), wantLen, ok)
		}

		var got []byte
		switch name {
		case "hello":
			m, ok := DecodeTerminalHello(want)
			if !ok {
				t.Fatalf("DecodeTerminalHello failed on fixture")
			}
			if m.TerminalID != mustDefString(t, defs, "FIXTURE_HELLO_ID_LEN") ||
				m.Board != mustDefString(t, defs, "FIXTURE_HELLO_BOARD_LEN") ||
				m.Firmware != mustDefString(t, defs, "FIXTURE_HELLO_FW_LEN") ||
				m.Token != mustDefString(t, defs, "FIXTURE_HELLO_TOK_LEN") ||
				int64(m.Width) != mustDefInt(t, defs, "FIXTURE_HELLO_WIDTH") ||
				int64(m.Height) != mustDefInt(t, defs, "FIXTURE_HELLO_HEIGHT") {
				t.Fatalf("hello decoded fields mismatch: %+v", m)
			}
			got = m.Encode()
		case "resume":
			m, ok := DecodeTerminalResume(want)
			if !ok {
				t.Fatalf("DecodeTerminalResume failed on fixture")
			}
			if m.Reserved0 != 0 || m.TerminalID != mustDefString(t, defs, "FIXTURE_RESUME_ID_LEN") {
				t.Fatalf("resume decoded fields mismatch: %+v", m)
			}
			got = m.Encode()
		case "telemetry":
			m, ok := DecodeProtoTelemetry(want)
			if !ok {
				t.Fatalf("DecodeProtoTelemetry failed on fixture")
			}
			if int64(m.WifiRssi) != mustDefInt(t, defs, "FIXTURE_TELEMETRY_WIFI_RSSI") ||
				int64(m.BatteryPct) != mustDefInt(t, defs, "FIXTURE_TELEMETRY_BATTERY_PCT") ||
				int64(m.FreeHeap) != mustDefInt(t, defs, "FIXTURE_TELEMETRY_FREE_HEAP") ||
				int64(m.UptimeS) != mustDefInt(t, defs, "FIXTURE_TELEMETRY_UPTIME_S") {
				t.Fatalf("telemetry decoded fields mismatch: %+v", m)
			}
			got = m.Encode()
		case "pointer":
			m, ok := DecodeProtoPointer(want)
			if !ok {
				t.Fatalf("DecodeProtoPointer failed on fixture")
			}
			if int64(m.X) != mustDefInt(t, defs, "FIXTURE_POINTER_X") ||
				int64(m.Y) != mustDefInt(t, defs, "FIXTURE_POINTER_Y") ||
				int64(m.RevLo) != mustDefInt(t, defs, "FIXTURE_POINTER_REV_LO") {
				t.Fatalf("pointer decoded fields mismatch: %+v", m)
			}
			got = m.Encode()
		case "rec_start":
			m, ok := DecodeProtoRecStart(want)
			if !ok {
				t.Fatalf("DecodeProtoRecStart failed on fixture")
			}
			if int64(m.Session) != mustDefInt(t, defs, "FIXTURE_REC_START_SESSION") ||
				m.Target != mustDefString(t, defs, "FIXTURE_REC_START_TARGET_LEN") {
				t.Fatalf("rec_start decoded fields mismatch: %+v", m)
			}
			got = m.Encode()
		case "rec_end":
			m, ok := DecodeProtoRecEnd(want)
			if !ok {
				t.Fatalf("DecodeProtoRecEnd failed on fixture")
			}
			if int64(m.Session) != mustDefInt(t, defs, "FIXTURE_REC_END_SESSION") ||
				int64(m.Cancelled) != mustDefInt(t, defs, "FIXTURE_REC_END_CANCELLED") ||
				m.Target != mustDefString(t, defs, "FIXTURE_REC_END_TARGET_LEN") {
				t.Fatalf("rec_end decoded fields mismatch: %+v", m)
			}
			got = m.Encode()
		case "tts_ack":
			m, ok := DecodeProtoTTSAck(want)
			if !ok {
				t.Fatalf("DecodeProtoTTSAck failed on fixture")
			}
			if int64(m.Aborted) != mustDefInt(t, defs, "FIXTURE_TTS_ACK_ABORTED") ||
				int64(m.AudioID) != mustDefInt(t, defs, "FIXTURE_TTS_ACK_AUDIO_ID") {
				t.Fatalf("tts_ack decoded fields mismatch: %+v", m)
			}
			got = m.Encode()
		case "welcome":
			m, ok := DecodeProtoWelcome(want)
			if !ok {
				t.Fatalf("DecodeProtoWelcome failed on fixture")
			}
			if m.Reserved0 != 0 ||
				int64(m.UdpPort) != mustDefInt(t, defs, "FIXTURE_WELCOME_UDP_PORT") ||
				int64(m.Ssrc) != mustDefInt(t, defs, "FIXTURE_WELCOME_SSRC") ||
				m.TerminalID != mustDefString(t, defs, "FIXTURE_WELCOME_ID_LEN") ||
				m.CompanionID != mustDefString(t, defs, "FIXTURE_WELCOME_COMP_LEN") {
				t.Fatalf("welcome decoded fields mismatch: %+v", m)
			}
			got = m.Encode()
		case "tts_ctrl":
			m, ok := DecodeProtoTTSCtrl(want)
			if !ok {
				t.Fatalf("DecodeProtoTTSCtrl failed on fixture")
			}
			if int64(m.Op) != mustDefInt(t, defs, "FIXTURE_TTS_CTRL_OP") ||
				int64(m.AudioID) != mustDefInt(t, defs, "FIXTURE_TTS_CTRL_AUDIO_ID") {
				t.Fatalf("tts_ctrl decoded fields mismatch: %+v", m)
			}
			got = m.Encode()
		case "ping":
			if len(want) != ProtoPingFixedSize {
				t.Fatalf("ping fixture len = %d", len(want))
			}
			var p [4]byte
			copy(p[:], want)
			got = ProtoPing{Payload: p}.Encode()
		case "pong":
			if len(want) != ProtoPongFixedSize {
				t.Fatalf("pong fixture len = %d", len(want))
			}
			var p [4]byte
			copy(p[:], want)
			got = ProtoPong{Payload: p}.Encode()
		case "reject":
			got = ProtoReject{
				Reason:  uint8(mustDefInt(t, defs, "FIXTURE_REJECT_REASON")),
				Message: mustDefString(t, defs, "FIXTURE_REJECT_MSG_LEN"),
			}.Encode()
		case "rec_ctrl":
			got = ProtoRecCtrl{
				Op:      uint8(mustDefInt(t, defs, "FIXTURE_REC_CTRL_OP")),
				Flags:   uint8(mustDefInt(t, defs, "FIXTURE_REC_CTRL_FLAGS")),
				Session: uint16(mustDefInt(t, defs, "FIXTURE_REC_CTRL_SESSION")),
				Target:  mustDefString(t, defs, "FIXTURE_REC_CTRL_TARGET_LEN"),
			}.Encode()
		case "chime":
			got = ProtoChime{
				Kind: uint8(mustDefInt(t, defs, "FIXTURE_CHIME_KIND")),
			}.Encode()
		case "power":
			got = ProtoPower{
				Level: uint8(mustDefInt(t, defs, "FIXTURE_POWER_LEVEL")),
			}.Encode()
		case "volume":
			got = ProtoVolume{
				Level:       uint8(mustDefInt(t, defs, "FIXTURE_VOLUME_LEVEL")),
				Persist:     uint8(mustDefInt(t, defs, "FIXTURE_VOLUME_PERSIST")),
				Reserved0:   0xFF, // must encode as 0
				TerminalID:  mustDefString(t, defs, "FIXTURE_VOLUME_ID_LEN"),
				CompanionID: mustDefString(t, defs, "FIXTURE_VOLUME_COMP_LEN"),
			}.Encode()
		case "status":
			got = ProtoStatus{
				Reserved0: 0xDEADBEEF, // all reserved fields must encode as 0
				State:     uint8(mustDefInt(t, defs, "FIXTURE_STATUS_STATE")),
				Reserved1: 0xAA,
				Reserved2: 0x55,
				Reserved3: "must-be-ignored",
			}.Encode()
		case "voice_owner":
			got = ProtoVoiceOwner{
				Reserved0:   0xCAFEBABE, // must encode as 0
				CompanionID: mustDefString(t, defs, "FIXTURE_VOICE_OWNER_COMP_LEN"),
				TerminalID:  mustDefString(t, defs, "FIXTURE_VOICE_OWNER_TERM_LEN"),
			}.Encode()
		default:
			t.Fatalf("unhandled C fixture %q in %s", name, path)
		}

		if !bytes.Equal(got, want) {
			t.Fatalf("fixture %s wire mismatch:\ngot:  %x\nwant: %x", name, got, want)
		}
		checked[name] = true
	}

	if len(checked) != len(arrays) {
		t.Fatalf("checked %d fixtures, parsed %d", len(checked), len(arrays))
	}
}

func randMixedString(rng *rand.Rand, maxLen int) string {
	target := rng.IntN(maxLen + 1)
	if rng.IntN(4) == 0 {
		// Bias toward boundary lengths around 255.
		target = 250 + rng.IntN(20)
	}
	alphabet := []rune("abcXYZ0123-_./éü日本語🦊")
	var b strings.Builder
	for b.Len() < target {
		if rng.IntN(3) == 0 {
			b.WriteByte(byte('a' + rng.IntN(26)))
		} else {
			b.WriteRune(alphabet[rng.IntN(len(alphabet))])
		}
	}
	return b.String()
}

func trunc255(s string) string {
	if len(s) > 255 {
		return s[:255]
	}
	return s
}

// TestPBTProtoStringTruncationAndReservedZeroing fuzzes string lengths 0..512
// (ASCII + UTF-8) and arbitrary non-zero reserved fields across all structured
// wire messages, asserting wire truncation to 255 bytes, zeroed reserved bytes
// on the wire, and clean decode/re-encode round-trip.
func TestPBTProtoStringTruncationAndReservedZeroing(t *testing.T) {
	rng := rand.New(rand.NewPCG(0x5452554e, 0x435a4552))

	for trial := range 250 {
		// 1. TerminalHello (5 variable strings)
		h := TerminalHello{
			ProtoVersion:   ProtoVersion1,
			Kind:           byte(rng.IntN(256)),
			CapsMask:       rng.Uint32(),
			DisplayFormats: byte(rng.IntN(256)),
			FrameCodecs:    byte(rng.IntN(256)),
			Width:          uint16(rng.IntN(65536)),
			Height:         uint16(rng.IntN(65536)),
			Shape:          byte(rng.IntN(256)),
			Flags:          byte(rng.IntN(256)),
			UdpPort:        uint16(rng.IntN(65536)),
			TerminalID:     randMixedString(rng, 512),
			CompanionID:    randMixedString(rng, 512),
			Board:          randMixedString(rng, 512),
			Firmware:       randMixedString(rng, 512),
			Token:          randMixedString(rng, 512),
		}
		hWire := h.Encode()
		wantHLen := TerminalHelloFixedSize +
			len(trunc255(h.TerminalID)) + len(trunc255(h.CompanionID)) +
			len(trunc255(h.Board)) + len(trunc255(h.Firmware)) + len(trunc255(h.Token))
		if len(hWire) != wantHLen {
			t.Fatalf("trial %d: TerminalHello wire len = %d, want %d", trial, len(hWire), wantHLen)
		}
		gotH, ok := DecodeTerminalHello(hWire)
		if !ok {
			t.Fatalf("trial %d: DecodeTerminalHello failed", trial)
		}
		wantH := h
		wantH.TerminalID = trunc255(h.TerminalID)
		wantH.CompanionID = trunc255(h.CompanionID)
		wantH.Board = trunc255(h.Board)
		wantH.Firmware = trunc255(h.Firmware)
		wantH.Token = trunc255(h.Token)
		if gotH != wantH {
			t.Fatalf("trial %d: TerminalHello mismatch after truncation", trial)
		}
		if !bytes.Equal(gotH.Encode(), hWire) {
			t.Fatalf("trial %d: TerminalHello re-encode drift", trial)
		}

		// 2. TerminalResume (Reserved0 + TerminalID)
		var tok [ResumeTokenLen]byte
		for i := range tok {
			tok[i] = byte(rng.IntN(256))
		}
		res := TerminalResume{
			ProtoVersion: ProtoVersion1,
			ResumeToken:  tok,
			Reserved0:    rng.Uint32() | 1,
			TerminalID:   randMixedString(rng, 512),
		}
		resWire := res.Encode()
		if v := binary.LittleEndian.Uint32(resWire[17:21]); v != 0 {
			t.Fatalf("trial %d: TerminalResume reserved0 not zeroed on wire: %x", trial, v)
		}
		gotRes, ok := DecodeTerminalResume(resWire)
		if !ok || gotRes.Reserved0 != 0 || gotRes.TerminalID != trunc255(res.TerminalID) || gotRes.ResumeToken != tok {
			t.Fatalf("trial %d: TerminalResume decode mismatch: %+v", trial, gotRes)
		}
		if !bytes.Equal(gotRes.Encode(), resWire) {
			t.Fatalf("trial %d: TerminalResume re-encode drift", trial)
		}

		// 3. ProtoWelcome (Reserved0 + 2 strings)
		wel := ProtoWelcome{
			ProtoVersion:   ProtoVersion1,
			Flags:          byte(rng.IntN(256)),
			UdpPort:        uint16(rng.IntN(65536)),
			Ssrc:           rng.Uint32(),
			MaxMsgBytes:    rng.Uint32(),
			ResumeWindowMS: rng.Uint32(),
			Reserved0:      rng.Uint32() | 1,
			ResumeToken:    tok,
			TerminalID:     randMixedString(rng, 512),
			CompanionID:    randMixedString(rng, 512),
		}
		welWire := wel.Encode()
		if v := binary.LittleEndian.Uint32(welWire[16:20]); v != 0 {
			t.Fatalf("trial %d: ProtoWelcome reserved0 not zeroed on wire: %x", trial, v)
		}
		gotWel, ok := DecodeProtoWelcome(welWire)
		if !ok || gotWel.Reserved0 != 0 ||
			gotWel.TerminalID != trunc255(wel.TerminalID) ||
			gotWel.CompanionID != trunc255(wel.CompanionID) ||
			gotWel.Ssrc != wel.Ssrc {
			t.Fatalf("trial %d: ProtoWelcome decode mismatch", trial)
		}
		if !bytes.Equal(gotWel.Encode(), welWire) {
			t.Fatalf("trial %d: ProtoWelcome re-encode drift", trial)
		}

		// 4. ProtoRecStart & ProtoRecEnd
		rs := ProtoRecStart{Session: uint16(rng.IntN(65536)), Target: randMixedString(rng, 512)}
		rsWire := rs.Encode()
		if gotRS, ok := DecodeProtoRecStart(rsWire); !ok || gotRS.Session != rs.Session || gotRS.Target != trunc255(rs.Target) || !bytes.Equal(gotRS.Encode(), rsWire) {
			t.Fatalf("trial %d: ProtoRecStart round-trip mismatch", trial)
		}
		re := ProtoRecEnd{Session: uint16(rng.IntN(65536)), Cancelled: byte(rng.IntN(256)), Target: randMixedString(rng, 512)}
		reWire := re.Encode()
		if gotRE, ok := DecodeProtoRecEnd(reWire); !ok || gotRE.Session != re.Session || gotRE.Cancelled != re.Cancelled || gotRE.Target != trunc255(re.Target) || !bytes.Equal(gotRE.Encode(), reWire) {
			t.Fatalf("trial %d: ProtoRecEnd round-trip mismatch", trial)
		}

		// 5. ProtoReject & ProtoRecCtrl (encode-only truncation)
		rej := ProtoReject{Reason: byte(rng.IntN(256)), Message: randMixedString(rng, 512)}
		rejWire := rej.Encode()
		if len(rejWire) != ProtoRejectFixedSize+len(trunc255(rej.Message)) || int(rejWire[1]) != len(trunc255(rej.Message)) {
			t.Fatalf("trial %d: ProtoReject truncation mismatch len=%d", trial, len(rejWire))
		}
		rc := ProtoRecCtrl{Op: byte(rng.IntN(256)), Flags: byte(rng.IntN(256)), Session: uint16(rng.IntN(65536)), Target: randMixedString(rng, 512)}
		rcWire := rc.Encode()
		if len(rcWire) != ProtoRecCtrlFixedSize+len(trunc255(rc.Target)) || int(rcWire[4]) != len(trunc255(rc.Target)) {
			t.Fatalf("trial %d: ProtoRecCtrl truncation mismatch len=%d", trial, len(rcWire))
		}

		// 6. ProtoVolume (Reserved0 byte at offset 2 + 2 strings)
		vol := ProtoVolume{
			Level:       byte(rng.IntN(101)),
			Persist:     byte(rng.IntN(2)),
			Reserved0:   byte(1 + rng.IntN(255)),
			TerminalID:  randMixedString(rng, 512),
			CompanionID: randMixedString(rng, 512),
		}
		volWire := vol.Encode()
		if volWire[2] != 0 {
			t.Fatalf("trial %d: ProtoVolume reserved0 byte = %d, want 0", trial, volWire[2])
		}
		if len(volWire) != ProtoVolumeFixedSize+len(trunc255(vol.TerminalID))+len(trunc255(vol.CompanionID)) {
			t.Fatalf("trial %d: ProtoVolume wire len mismatch", trial)
		}

		// 7. ProtoStatus (all reserved fields + reserved string zeroed)
		st := ProtoStatus{
			Reserved0: rng.Uint32() | 1,
			State:     byte(rng.IntN(256)),
			Reserved1: byte(1 + rng.IntN(255)),
			Reserved2: byte(1 + rng.IntN(255)),
			Reserved3: randMixedString(rng, 512),
		}
		stWire := st.Encode()
		if len(stWire) != ProtoStatusFixedSize {
			t.Fatalf("trial %d: ProtoStatus len = %d, want %d", trial, len(stWire), ProtoStatusFixedSize)
		}
		wantSt := []byte{0, 0, 0, 0, st.State, 0, 0, 0, 0}
		if !bytes.Equal(stWire, wantSt) {
			t.Fatalf("trial %d: ProtoStatus wire = %x, want %x", trial, stWire, wantSt)
		}

		// 8. ProtoVoiceOwner (Reserved0 at offset 0..3 + 2 strings)
		vo := ProtoVoiceOwner{
			Reserved0:   rng.Uint32() | 1,
			CompanionID: randMixedString(rng, 512),
			TerminalID:  randMixedString(rng, 512),
		}
		voWire := vo.Encode()
		if v := binary.LittleEndian.Uint32(voWire[0:4]); v != 0 {
			t.Fatalf("trial %d: ProtoVoiceOwner reserved0 = %x, want 0", trial, v)
		}
		if len(voWire) != ProtoVoiceOwnerFixedSize+len(trunc255(vo.CompanionID))+len(trunc255(vo.TerminalID)) {
			t.Fatalf("trial %d: ProtoVoiceOwner wire len mismatch", trial)
		}
	}
}

type tsInterfaceField struct {
	name     string
	optional bool
	typ      string
}

func parseTSScreenInterfaces(t *testing.T, src string) map[string][]tsInterfaceField {
	t.Helper()
	out := make(map[string][]tsInterfaceField)
	ifaceRe := regexp.MustCompile(`(?s)export interface (Screen[A-Za-z0-9_]*)\s*\{([^}]*)\}`)
	fieldRe := regexp.MustCompile(`^\s*([A-Za-z0-9_]+)(\?)?:\s*([^;]+);\s*$`)
	for _, m := range ifaceRe.FindAllStringSubmatch(src, -1) {
		name := m[1]
		var fields []tsInterfaceField
		for _, line := range strings.Split(m[2], "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, "/*") || strings.HasPrefix(trimmed, "*") {
				continue
			}
			fm := fieldRe.FindStringSubmatch(line)
			if fm == nil {
				t.Fatalf("unparseable TS field line in %s: %q", name, line)
			}
			fields = append(fields, tsInterfaceField{
				name:     fm[1],
				optional: fm[2] == "?",
				typ:      strings.TrimSpace(fm[3]),
			})
		}
		out[name] = fields
	}
	return out
}

func goExprToTSType(expr ast.Expr) (string, bool) {
	switch e := expr.(type) {
	case *ast.Ident:
		switch e.Name {
		case "string":
			return "string", true
		case "bool":
			return "boolean", true
		case "int", "int8", "int16", "int32", "int64",
			"uint", "uint8", "uint16", "uint32", "uint64", "float32", "float64":
			return "number", true
		default:
			if e.Name != "" && e.Name[0] >= 'A' && e.Name[0] <= 'Z' {
				return e.Name, true
			}
		}
	case *ast.ArrayType:
		elem, ok := goExprToTSType(e.Elt)
		if ok {
			return elem + "[]", true
		}
	}
	return "", false
}

// TestPBTEdgeScreenTSContract parses brain/src/edge_types_gen.ts and
// internal/edge/render.go via go/parser and verifies 1:1 Screen* type names,
// field names, types, and optionality.
func TestPBTEdgeScreenTSContract(t *testing.T) {
	renderPath := filepath.Join("..", "edge", "render.go")
	fset := token.NewFileSet()
	goFile, err := parser.ParseFile(fset, renderPath, nil, 0)
	if err != nil {
		t.Fatalf("parse %s: %v", renderPath, err)
	}

	type goField struct {
		jsonName string
		tsType   string
	}
	goScreens := make(map[string][]goField)
	for _, decl := range goFile.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.TYPE {
			continue
		}
		for _, rawSpec := range gd.Specs {
			ts, ok := rawSpec.(*ast.TypeSpec)
			if !ok || !strings.HasPrefix(ts.Name.Name, "Screen") {
				continue
			}
			st, ok := ts.Type.(*ast.StructType)
			if !ok {
				continue
			}
			var fields []goField
			for _, f := range st.Fields.List {
				if len(f.Names) != 1 {
					t.Fatalf("%s has non-single field declaration", ts.Name.Name)
				}
				jsonName := f.Names[0].Name
				if f.Tag != nil {
					tag := reflect.StructTag(strings.Trim(f.Tag.Value, "`")).Get("json")
					if tag != "" {
						jsonName = strings.Split(tag, ",")[0]
					}
				}
				typ, ok := goExprToTSType(f.Type)
				if !ok {
					t.Fatalf("%s.%s: unsupported Go field type", ts.Name.Name, jsonName)
				}
				fields = append(fields, goField{jsonName: jsonName, tsType: typ})
			}
			goScreens[ts.Name.Name] = fields
		}
	}
	if len(goScreens) == 0 {
		t.Fatalf("no Screen* structs found in %s", renderPath)
	}

	tsPath := filepath.Join("..", "..", "..", "brain", "src", "edge_types_gen.ts")
	tsRaw, err := os.ReadFile(tsPath)
	if err != nil {
		t.Fatalf("read %s: %v", tsPath, err)
	}
	tsScreens := parseTSScreenInterfaces(t, string(tsRaw))

	// Required-field contract per Screen* interface on the TS side.
	requiredFields := map[string]map[string]bool{
		"Screen":       {"kind": true},
		"ScreenItem":   {"id": true, "label": true},
		"ScreenChoice": {"id": true, "label": true, "value": true},
		"ScreenVoice":  {"id": true, "label": true},
		"ScreenRow":    {"title": true, "text": true},
	}

	for name, gFields := range goScreens {
		tFields, ok := tsScreens[name]
		if !ok {
			t.Errorf("Go struct %s in render.go is missing from %s", name, tsPath)
			continue
		}
		if len(gFields) != len(tFields) {
			t.Errorf("%s field count mismatch: Go=%d TS=%d", name, len(gFields), len(tFields))
			continue
		}
		req := requiredFields[name]
		if req == nil {
			t.Errorf("missing optionality contract for Screen type %s", name)
			continue
		}
		for i, gf := range gFields {
			tf := tFields[i]
			if gf.jsonName != tf.name {
				t.Errorf("%s[%d]: Go json %q != TS field %q", name, i, gf.jsonName, tf.name)
			}
			if gf.tsType != tf.typ {
				t.Errorf("%s.%s: Go type %q != TS type %q", name, gf.jsonName, gf.tsType, tf.typ)
			}
			wantOptional := !req[tf.name]
			if tf.optional != wantOptional {
				t.Errorf("%s.%s: TS optional=%v, want %v", name, tf.name, tf.optional, wantOptional)
			}
		}
	}
	for name := range tsScreens {
		if _, ok := goScreens[name]; !ok {
			t.Errorf("TS interface %s in %s is missing from render.go", name, tsPath)
		}
	}
}
