package proto

import "encoding/binary"

// Protocol constants matching firmware/main/proto.h.
const (
	ProtoMagic      = 76 // 'L'
	ProtoVersion1   = 1
	ProtoHeaderSize = 8
	ProtoMaxPayload = 327680
	ResumeTokenLen  = 16
	ResumeWindowMS  = 30000

	TermKindHardware  = 0
	DispRGB565        = 1 << 0
	CodecBitAll       = 15
	ShapeRound        = 0
	ShapeRect         = 1
	WelcomeFlagEdgeEP = 1 << 0

	CapBattery      = 1 << 0
	CapPointerRev   = 1 << 5
	CapEdgeEndpoint = 1 << 6

	RejectBadToken        = 1
	RejectBadVersion      = 2
	RejectUnknownTerminal = 3
	RejectBadCaps         = 6

	PtrTap         = 0
	RecOpStop      = 0
	RecOpStart     = 1
	RecOpCancel    = 2
	RecTargetEdgeE = 1 << 7

	TtsOpStop  = 0
	TtsOpStart = 1
	TtsOpEnd   = 2

	ChimeTap      = 0
	ChimeThink    = 1
	ChimeCancel   = 2
	ChimeIntercom = 3
	ChimeRing     = 4

	RtpVersionByte = 128
	RtpHeaderSize  = 12
	RtpPCMBytes    = 640
	RtpPacketBytes = 652
	RtpPTRecPCM    = 96

	TerminalHelloFixedSize   = 21
	ProtoPingFixedSize       = 4
	ProtoPongFixedSize       = 4
	ProtoRejectFixedSize     = 2
	ProtoRecCtrlFixedSize    = 5
	ProtoVolumeFixedSize     = 5
	ProtoStatusFixedSize     = 9
	ProtoVoiceOwnerFixedSize = 6
)

// Message type bytes.
const (
	MsgHello     uint8 = 0x01
	MsgResume    uint8 = 0x02
	MsgTelemetry uint8 = 0x03
	MsgPointer   uint8 = 0x04
	MsgRecStart  uint8 = 0x06
	MsgRecEnd    uint8 = 0x07
	MsgTTSAck    uint8 = 0x08
	MsgPing      uint8 = 0x0F
	MsgPong      uint8 = 0x10
	MsgWelcome   uint8 = 0x81
	MsgReject    uint8 = 0x82
	MsgFrame     uint8 = 0x83
	MsgRecCtrl   uint8 = 0x86
	MsgTTSCtrl   uint8 = 0x87
	MsgTTSPCM    uint8 = 0x88
	MsgChime     uint8 = 0x8A
	MsgPower     uint8 = 0x8B
	MsgVolume    uint8 = 0x8C
)

// Little-endian wire encoder/decoder cursors.
type enc struct{ b []byte }

func (e *enc) u8(v uint8) *enc   { e.b = append(e.b, v); return e }
func (e *enc) u16(v uint16) *enc { e.b = binary.LittleEndian.AppendUint16(e.b, v); return e }
func (e *enc) u32(v uint32) *enc { e.b = binary.LittleEndian.AppendUint32(e.b, v); return e }
func (e *enc) u64(v uint64) *enc { e.b = binary.LittleEndian.AppendUint64(e.b, v); return e }
func (e *enc) raw(v []byte) *enc { e.b = append(e.b, v...); return e }
func (e *enc) strs8(ss ...string) *enc {
	for i, s := range ss {
		if len(s) > 255 {
			ss[i] = s[:255]
		}
		e.b = append(e.b, byte(len(ss[i])))
	}
	for _, s := range ss {
		e.b = append(e.b, s...)
	}
	return e
}

var zero8 [8]byte

type dec struct {
	b  []byte
	ok bool
}

func (d *dec) take(n int) []byte {
	if !d.ok || len(d.b) < n {
		d.ok = false
		return nil
	}
	p := d.b[:n]
	d.b = d.b[n:]
	return p
}
func (d *dec) takeFixed(n int) []byte {
	if p := d.take(n); p != nil {
		return p
	}
	return zero8[:n]
}
func (d *dec) u8() uint8      { return d.takeFixed(1)[0] }
func (d *dec) u16() uint16    { return binary.LittleEndian.Uint16(d.takeFixed(2)) }
func (d *dec) u32() uint32    { return binary.LittleEndian.Uint32(d.takeFixed(4)) }
func (d *dec) u64() uint64    { return binary.LittleEndian.Uint64(d.takeFixed(8)) }
func (d *dec) raw(dst []byte) { copy(dst, d.take(len(dst))) }
func (d *dec) strs8(dst ...*string) {
	for i, n := range d.take(len(dst)) {
		if p := d.take(int(n)); p != nil {
			*dst[i] = string(p)
		}
	}
}

type TerminalHello struct {
	ProtoVersion, Kind          uint8
	CapsMask                    uint32
	DisplayFormats, FrameCodecs uint8
	Width, Height               uint16
	Shape, Flags                uint8
	UdpPort                     uint16
	TerminalID, CompanionID     string
	Board, Firmware, Token      string
}

func (m TerminalHello) Encode() []byte {
	return (&enc{}).u8(m.ProtoVersion).u8(m.Kind).u32(m.CapsMask).
		u8(m.DisplayFormats).u8(m.FrameCodecs).u16(m.Width).u16(m.Height).
		u8(m.Shape).u8(m.Flags).u16(m.UdpPort).
		strs8(m.TerminalID, m.CompanionID, m.Board, m.Firmware, m.Token).b
}

func DecodeTerminalHello(b []byte) (TerminalHello, bool) {
	d := dec{b: b, ok: true}
	m := TerminalHello{
		ProtoVersion: d.u8(), Kind: d.u8(), CapsMask: d.u32(),
		DisplayFormats: d.u8(), FrameCodecs: d.u8(), Width: d.u16(), Height: d.u16(),
		Shape: d.u8(), Flags: d.u8(), UdpPort: d.u16(),
	}
	d.strs8(&m.TerminalID, &m.CompanionID, &m.Board, &m.Firmware, &m.Token)
	return m, d.ok
}

type TerminalResume struct {
	ProtoVersion uint8
	ResumeToken  [16]byte
	Reserved0    uint32
	TerminalID   string
}

func (m TerminalResume) Encode() []byte {
	return (&enc{}).u8(m.ProtoVersion).raw(m.ResumeToken[:]).u32(0).strs8(m.TerminalID).b
}

func DecodeTerminalResume(b []byte) (TerminalResume, bool) {
	d := dec{b: b, ok: true}
	m := TerminalResume{ProtoVersion: d.u8()}
	d.raw(m.ResumeToken[:])
	m.Reserved0 = d.u32()
	d.strs8(&m.TerminalID)
	return m, d.ok
}

type ProtoTelemetry struct {
	WifiRssi, BatteryPct int16
	Charging, CpuPct     uint8
	Flags, Pad           uint8
	FreeHeap, UptimeS    uint32
}

func (m ProtoTelemetry) Encode() []byte {
	return (&enc{}).u16(uint16(m.WifiRssi)).u16(uint16(m.BatteryPct)).
		u8(m.Charging).u8(m.CpuPct).u8(m.Flags).u8(m.Pad).u32(m.FreeHeap).u32(m.UptimeS).b
}

func DecodeProtoTelemetry(b []byte) (ProtoTelemetry, bool) {
	d := dec{b: b, ok: true}
	return ProtoTelemetry{
		WifiRssi: int16(d.u16()), BatteryPct: int16(d.u16()),
		Charging: d.u8(), CpuPct: d.u8(), Flags: d.u8(), Pad: d.u8(),
		FreeHeap: d.u32(), UptimeS: d.u32(),
	}, d.ok
}

type ProtoPointer struct {
	Kind, Pad   uint8
	X, Y, RevLo uint16
}

func (m ProtoPointer) Encode() []byte {
	return (&enc{}).u8(m.Kind).u8(m.Pad).u16(m.X).u16(m.Y).u16(m.RevLo).b
}

func DecodeProtoPointer(b []byte) (ProtoPointer, bool) {
	d := dec{b: b, ok: true}
	return ProtoPointer{Kind: d.u8(), Pad: d.u8(), X: d.u16(), Y: d.u16(), RevLo: d.u16()}, d.ok
}

type ProtoRecStart struct {
	Session uint16
	Target  string
}

func (m ProtoRecStart) Encode() []byte { return (&enc{}).u16(m.Session).strs8(m.Target).b }

func DecodeProtoRecStart(b []byte) (ProtoRecStart, bool) {
	d := dec{b: b, ok: true}
	m := ProtoRecStart{Session: d.u16()}
	d.strs8(&m.Target)
	return m, d.ok
}

type ProtoRecEnd struct {
	Session   uint16
	Cancelled uint8
	Target    string
}

func (m ProtoRecEnd) Encode() []byte {
	return (&enc{}).u16(m.Session).u8(m.Cancelled).strs8(m.Target).b
}

func DecodeProtoRecEnd(b []byte) (ProtoRecEnd, bool) {
	d := dec{b: b, ok: true}
	m := ProtoRecEnd{Session: d.u16(), Cancelled: d.u8()}
	d.strs8(&m.Target)
	return m, d.ok
}

type ProtoTTSAck struct {
	Aborted uint8
	AudioID uint64
}

func (m ProtoTTSAck) Encode() []byte { return (&enc{}).u8(m.Aborted).u64(m.AudioID).b }

func DecodeProtoTTSAck(b []byte) (ProtoTTSAck, bool) {
	d := dec{b: b, ok: true}
	return ProtoTTSAck{Aborted: d.u8(), AudioID: d.u64()}, d.ok
}

type ProtoPing struct{ Payload [4]byte }
type ProtoPong struct{ Payload [4]byte }

func (m ProtoPing) Encode() []byte { return append([]byte(nil), m.Payload[:]...) }
func (m ProtoPong) Encode() []byte { return append([]byte(nil), m.Payload[:]...) }

type ProtoWelcome struct {
	ProtoVersion, Flags       uint8
	UdpPort                   uint16
	Ssrc, MaxMsgBytes         uint32
	ResumeWindowMS, Reserved0 uint32
	ResumeToken               [16]byte
	TerminalID, CompanionID   string
}

func (m ProtoWelcome) Encode() []byte {
	return (&enc{}).u8(m.ProtoVersion).u8(m.Flags).u16(m.UdpPort).
		u32(m.Ssrc).u32(m.MaxMsgBytes).u32(m.ResumeWindowMS).u32(0).
		raw(m.ResumeToken[:]).strs8(m.TerminalID, m.CompanionID).b
}

func DecodeProtoWelcome(b []byte) (ProtoWelcome, bool) {
	d := dec{b: b, ok: true}
	m := ProtoWelcome{
		ProtoVersion: d.u8(), Flags: d.u8(), UdpPort: d.u16(),
		Ssrc: d.u32(), MaxMsgBytes: d.u32(), ResumeWindowMS: d.u32(), Reserved0: d.u32(),
	}
	d.raw(m.ResumeToken[:])
	d.strs8(&m.TerminalID, &m.CompanionID)
	return m, d.ok
}

type ProtoReject struct {
	Reason  uint8
	Message string
}

func (m ProtoReject) Encode() []byte { return (&enc{}).u8(m.Reason).strs8(m.Message).b }

type ProtoRecCtrl struct {
	Op, Flags uint8
	Session   uint16
	Target    string
}

func (m ProtoRecCtrl) Encode() []byte {
	return (&enc{}).u8(m.Op).u8(m.Flags).u16(m.Session).strs8(m.Target).b
}

type ProtoTTSCtrl struct {
	Op      uint8
	AudioID uint64
}

func (m ProtoTTSCtrl) Encode() []byte { return (&enc{}).u8(m.Op).u64(m.AudioID).b }

func DecodeProtoTTSCtrl(b []byte) (ProtoTTSCtrl, bool) {
	d := dec{b: b, ok: true}
	return ProtoTTSCtrl{Op: d.u8(), AudioID: d.u64()}, d.ok
}

type ProtoChime struct{ Kind uint8 }
type ProtoPower struct{ Level uint8 }

func (m ProtoChime) Encode() []byte { return []byte{m.Kind} }
func (m ProtoPower) Encode() []byte { return []byte{m.Level} }

type ProtoVolume struct {
	Level, Persist, Reserved0 uint8
	TerminalID, CompanionID   string
}

func (m ProtoVolume) Encode() []byte {
	return (&enc{}).u8(m.Level).u8(m.Persist).u8(0).strs8(m.TerminalID, m.CompanionID).b
}

type ProtoStatus struct {
	Reserved0            uint32
	State                uint8
	Reserved1, Reserved2 uint8
	Reserved3            string
}

func (m ProtoStatus) Encode() []byte {
	return (&enc{}).u32(0).u8(m.State).u8(0).u8(0).u16(0).b
}

type ProtoVoiceOwner struct {
	Reserved0               uint32
	CompanionID, TerminalID string
}

func (m ProtoVoiceOwner) Encode() []byte {
	return (&enc{}).u32(0).strs8(m.CompanionID, m.TerminalID).b
}
