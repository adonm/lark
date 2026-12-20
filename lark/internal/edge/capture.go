package edge

import (
	"bytes"
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"lark/internal/audio"
	proto "lark/internal/proto"
)

type cancelReason uint8

const (
	cancelSend cancelReason = iota
	cancelUser
	// cancelSupersede ends a capture because a newer one is starting. The
	// brain already knows: it asked for the new capture, so this must not emit
	// turn.cancel and flip the terminal back to idle.
	cancelSupersede
)

const (
	// captureStopWait bounds how long a new capture waits for the previous
	// capture goroutine to emit its RecOpStop/RecOpCancel.
	captureStopWait = time.Second
	// captureRecEndWait bounds the wait for the board to acknowledge that stop
	// with MsgRecEnd before RecOpStart or TtsOpStart is sent.
	captureRecEndWait = 200 * time.Millisecond
	// captureRecEndFresh ignores stops older than this: by then the board's
	// audio task has certainly exited and starting a new stream is safe.
	captureRecEndFresh = 350 * time.Millisecond
)

type micPacket struct {
	pcm []byte
	at  time.Time
}

type probeResult struct {
	at       time.Duration
	voicedAt time.Duration
	n        int
	text     string
	err      error
}

type smartTurnRequest struct {
	at  time.Duration
	pcm []byte
}

type smartTurnResult struct {
	at   time.Duration
	prob float32
}

// Smart Turn only looks at the last eight seconds, so the async predictor
// copies just that tail instead of the whole utterance.
const smartTurnWindowBytes = sampleRate * 2 * 8

// probeScratch grows one clip across quiet probes instead of allocating a fresh
// utterance copy on every pause. Only one probe runs at a time, and a new fill
// happens after the previous result arrives, so the worker never reads a
// buffer that is being rewritten.
type probeScratch struct {
	buf []byte
	n   int
}

func (p *probeScratch) fill(pcm []byte, n int) []byte {
	if n < p.n || len(p.buf) != p.n {
		p.buf = append(p.buf[:0], pcm[:n]...)
	} else if n > p.n {
		p.buf = append(p.buf, pcm[p.n:n]...)
	}
	p.n = n
	return p.buf
}

// captureState is one open microphone window. The RTP hot path writes packets
// through cap.packets; only this goroutine reads them.
type captureState struct {
	t     *Terminal
	limit time.Duration

	packets  chan micPacket
	free     chan []byte
	ctx      context.Context
	cancelFn context.CancelFunc
	cancelCh chan cancelReason
	done     chan struct{}

	// Device capture mode (capture.start), zero otherwise.
	device    bool
	captureID string
	outPath   string
	seconds   int

	session      uint16
	reason       atomic.Int32
	boardStopped atomic.Bool
}

func newCapture(t *Terminal, limit time.Duration) *captureState {
	ctx, cancel := context.WithCancel(context.Background())
	c := &captureState{
		t: t, limit: limit,
		packets: make(chan micPacket, 256), free: make(chan []byte, 64),
		ctx: ctx, cancelFn: cancel, cancelCh: make(chan cancelReason, 1),
		done: make(chan struct{}),
	}
	for range cap(c.free) {
		c.free <- make([]byte, 640)
	}
	return c
}

func (c *captureState) cancel(reason cancelReason) {
	c.reason.Store(int32(reason))
	if reason == cancelUser || reason == cancelSupersede {
		c.cancelFn()
	}
	select {
	case c.cancelCh <- reason:
	default:
	}
}

func (c *captureState) putSlot(b []byte) {
	select {
	case c.free <- b:
	default:
	}
}

func (c *captureState) getSlot() []byte {
	select {
	case b := <-c.free:
		return b
	default:
		return nil
	}
}

func (t *Terminal) openCapture(c *captureState) {
	t.stopCapture()
	c.session = uint16(t.nextTurn())
	var flags uint8
	if t.info.caps&proto.CapEdgeEndpoint != 0 {
		flags |= proto.RecTargetEdgeE
	}
	t.ctrl(proto.MsgRecCtrl, proto.ProtoRecCtrl{Op: proto.RecOpStart, Flags: flags, Session: c.session}.Encode())
	t.capture.active.Store(c)
	t.capture.pending.Store(c)
	t.screen.mode = modeRecording
	go c.run()
}

func (t *Terminal) beginCapture() {
	t.openCapture(newCapture(t, endpointLimit))
}

func (t *Terminal) ingestRTP(pcm []byte, at time.Time) {
	c := t.capture.pending.Load()
	if c == nil {
		return
	}
	slot := c.getSlot()
	if slot == nil {
		return
	}
	n := copy(slot, pcm)
	pkt := micPacket{pcm: slot[:n], at: at}
	select {
	case c.packets <- pkt:
	default:
		c.putSlot(slot)
	}
}

func (c *captureState) run() {
	defer close(c.done)
	defer c.finish()
	if c.device {
		c.runDevice()
		return
	}
	vad := c.t.deps.e.models.newVAD()
	if vad == nil {
		vad = &energyVAD{}
	}
	defer vad.Close()
	u := &utterance{pcm: make([]byte, 0, utteranceBytes(c.limit))}
	var (
		probeCh             <-chan probeResult
		probeVoicedAt       time.Duration = -1
		probeLaunchVoicedAt time.Duration = -1
		probeText           string
		scratch             probeScratch
		specSeq             uint64
		specVoicedAt        time.Duration = -1
		specLive            bool
		specCount           int
		// smartProb belongs to smartProbAt; -1 means no prediction for the
		// current pause yet. A busy worker keeps its buffer untouched until the
		// result returns, so predicting never races the RTP packet loop.
		smartProb   float32       = -1
		smartProbAt time.Duration = -1
		smartBusy   bool
		smartBuf    []byte
		speechAt    time.Time
		lastTick    time.Time
	)
	probeCtx, cancelProbes := context.WithCancel(c.ctx)
	defer cancelProbes()

	// STT and Smart Turn run off the packet loop. Pass an owned copy of the
	// scratch clip to Transcribe so a slow or timed-out worker cannot race
	// with a subsequent scratch.fill.
	launchProbe := func(n int, at, voicedAt time.Duration) {
		clip := bytes.Clone(scratch.fill(u.pcm, n))
		ch := make(chan probeResult, 1)
		probeCh = ch
		probeLaunchVoicedAt = voicedAt
		ctx := probeCtx
		go func() {
			text, err := c.t.transcribe(ctx, clip)
			ch <- probeResult{at: at, voicedAt: voicedAt, n: n, text: text, err: err}
		}()
	}

	// Only probe once speech has paused for endpointSpecQuiet, and at most once
	// per pause (covering the current lastVoicedAt), avoiding redundant WAN STT
	// requests while the speaker is still talking.
	maybeLaunchQuietProbe := func(at time.Duration) {
		if probeCh != nil || len(u.pcm) == 0 || !u.policy.voiced || u.policy.inVoice {
			return
		}
		if at-u.policy.lastVoicedAt < endpointSpecQuiet {
			return
		}
		if probeVoicedAt >= u.policy.lastVoicedAt || probeLaunchVoicedAt >= u.policy.lastVoicedAt {
			return
		}
		launchProbe(len(u.pcm), at, u.policy.lastVoicedAt)
	}

	commitCapture := func() {
		reuse := probeText != "" && u.policy.voiced && probeVoicedAt == u.policy.lastVoicedAt
		var inFlight <-chan probeResult
		if !reuse && probeCh != nil && u.policy.voiced && probeLaunchVoicedAt == u.policy.lastVoicedAt {
			inFlight = probeCh
		} else {
			cancelProbes()
		}
		c.commit(u, probeText, reuse, inFlight, speechAt, specSeq, specCount)
	}

	smartReq := make(chan smartTurnRequest, 1)
	smartRes := make(chan smartTurnResult, 1)
	go func() {
		for {
			select {
			case <-c.ctx.Done():
				return
			case req := <-smartReq:
				prob := c.t.predict(req.pcm)
				select {
				case smartRes <- smartTurnResult{at: req.at, prob: prob}:
				case <-c.ctx.Done():
					return
				}
			}
		}
	}()

	requestSmartTurn := func() {
		if smartBusy {
			return
		}
		if len(u.pcm) > smartTurnWindowBytes {
			smartBuf = append(smartBuf[:0], u.pcm[len(u.pcm)-smartTurnWindowBytes:]...)
		} else {
			smartBuf = append(smartBuf[:0], u.pcm...)
		}
		select {
		case smartReq <- smartTurnRequest{at: u.policy.lastVoicedAt, pcm: smartBuf}:
			smartBusy = true
		default:
		}
	}

	classify := func(at time.Duration) decision {
		if u.policy.voiced && !u.policy.inVoice {
			silence := at - u.policy.lastVoicedAt
			if silence >= endpointSpecQuiet && smartProbAt != u.policy.lastVoicedAt {
				requestSmartTurn()
			}
		}
		prob := float32(-1)
		if smartProbAt == u.policy.lastVoicedAt {
			prob = smartProb
		}
		return u.policy.classify(at, endpointCap, c.limit, prob)
	}

	finishIfStopped := func(at time.Duration) bool {
		d := classify(at)
		if !d.stops() {
			return false
		}
		if d.discards() {
			c.emitCancel(specSeq, "noise")
		} else {
			commitCapture()
		}
		return true
	}

	poll := time.NewTimer(endpointFrame)
	defer poll.Stop()
	for {
		select {
		case <-c.ctx.Done():
			if cancelReason(c.reason.Load()) == cancelUser {
				c.emitCancel(specSeq, "user")
			}
			return
		case reason := <-c.cancelCh:
			switch reason {
			case cancelUser:
				c.emitCancel(specSeq, "user")
				return
			case cancelSupersede:
				return
			default:
				commitCapture()
				return
			}
		case result := <-smartRes:
			smartBusy = false
			smartProbAt = result.at
			smartProb = result.prob
		case result := <-probeCh:
			probeCh = nil
			if result.err != nil || result.text == "" {
				break
			}
			probeVoicedAt, probeText = result.voicedAt, result.text
			u.policy.observeProgress(result.text)
			at := max(u.clock(), result.at)
			if !specLive && u.policy.voiced && !u.policy.inVoice &&
				result.voicedAt == u.policy.lastVoicedAt && at-u.policy.lastVoicedAt >= endpointSpecQuiet {
				specSeq = c.t.nextTurn()
				specVoicedAt = u.policy.lastVoicedAt
				specLive = true
				specCount++
				speechMS := int64(0)
				if !speechAt.IsZero() {
					speechMS = speechAt.UnixMilli()
				}
				c.t.deps.e.emit("turn.speculate", map[string]any{
					"terminal_id": c.t.info.id, "seq": specSeq, "transcript": result.text,
					"speech_at_ms": speechMS,
				})
			}
		case pkt := <-c.packets:
			u.add(pkt.pcm, vad)
			if speechAt.IsZero() && u.policy.inVoice {
				speechAt = pkt.at
			}
			c.putSlot(pkt.pcm)
			at := u.clock()
			maybeLaunchQuietProbe(at)
			// A speculation only dies when new voiced speech arrives past the
			// pause it speculated on.
			if specLive && u.policy.inVoice && u.policy.lastVoicedAt > specVoicedAt {
				c.emitCancel(specSeq, "speech")
				specLive = false
			}
			if finishIfStopped(at) {
				return
			}
			lastTick = pkt.at
		case <-poll.C:
			poll.Reset(endpointFrame)
			if len(c.packets) > 0 {
				continue
			}
			// The policy clock normally advances with received audio. When RTP
			// stops, the packet path can no longer move it; fall back to wall
			// time so endpointing (and the idle discard) still fires instead of
			// leaving the turn open until the window limit.
			now := time.Now()
			if lastTick.IsZero() {
				lastTick = now
			}
			at := u.clock() + max(0, now.Sub(lastTick))
			// Without RTP no VAD frame can end the voice, so the wall clock
			// has to expire it or the turn stays open for the whole window.
			if u.policy.inVoice && at-u.policy.lastVoicedAt >= endpointFrame {
				u.policy.inVoice = false
			}
			maybeLaunchQuietProbe(at)
			if finishIfStopped(at) {
				return
			}
		}
	}
}

func (c *captureState) transcribeCommit(u *utterance) string {
	text, err := c.t.transcribe(c.ctx, u.clip())
	if err != nil {
		if c.ctx.Err() == nil {
			c.t.logf("stt.error terminal=%s err=%v", c.t.info.id, err)
		}
		return ""
	}
	return text
}

func (c *captureState) commit(u *utterance, cached string, reuse bool, inFlight <-chan probeResult, speechAt time.Time, seq uint64, specs int) {
	// Tell the board to stop recording immediately so it closes I2S and sends
	// MsgRecEnd in parallel with final STT (instead of staying in recording
	// mode and rejecting fast-path or speculated TtsOpStart replies).
	c.stopBoard()
	text := cached
	var stt time.Duration
	if !reuse || text == "" {
		start := time.Now()
		if inFlight != nil {
			select {
			case res := <-inFlight:
				if res.err == nil && res.text != "" {
					text = res.text
				}
			case <-c.ctx.Done():
			}
		}
		if text == "" && c.ctx.Err() == nil {
			text = c.transcribeCommit(u)
		}
		stt = time.Since(start)
	}
	if c.ctx.Err() != nil {
		if cancelReason(c.reason.Load()) == cancelUser {
			c.emitCancel(seq, "user")
		}
		return
	}
	c.commitText(text, u, speechAt, seq, specs, stt)
}

func (c *captureState) commitText(text string, u *utterance, speechAt time.Time, seq uint64, specs int, stt time.Duration) {
	audioMS := pcmDuration(len(u.pcm)).Milliseconds()
	peak, rms := pcmPeakRMS(u.pcm)
	if isFillerTranscript(text) {
		c.t.deps.e.logf("turn.not_caught terminal=%s audio_ms=%d voiced=%v peak=%d rms=%.0f stt_ms=%d text=%q",
			c.t.info.id, audioMS, u.policy.voiced, peak, rms, stt.Milliseconds(), text)
		c.t.deps.e.emit("turn.not_caught", map[string]any{"terminal_id": c.t.info.id})
		return
	}
	// Ensure the board has finished closing its recording session before the
	// brain can respond with an immediate TtsOpStart (fast-path or speculated).
	c.t.awaitBoardRecEnd()
	if seq == 0 {
		seq = c.t.nextTurn()
	}
	speechMS := int64(0)
	if !speechAt.IsZero() {
		speechMS = speechAt.UnixMilli()
	}
	c.t.deps.e.logf("turn.commit terminal=%s audio_ms=%d voiced=%v peak=%d rms=%.0f spec=%d stt_ms=%d",
		c.t.info.id, audioMS, u.policy.voiced, peak, rms, specs, stt.Milliseconds())
	c.t.deps.e.emit("turn.commit", map[string]any{
		"terminal_id": c.t.info.id, "seq": seq, "transcript": text,
		"speech_at_ms": speechMS,
		"audio_ms":     audioMS,
	})
}

func pcmPeakRMS(pcm []byte) (int, float64) {
	n := len(pcm) / 2
	if n == 0 {
		return 0, 0
	}
	var peak int
	var sum float64
	for i := 0; i+1 < len(pcm); i += 2 {
		s := int(int16(le.Uint16(pcm[i:])))
		if a := max(s, -s); a > peak {
			peak = a
		}
		sum += float64(s) * float64(s)
	}
	return peak, math.Sqrt(sum / float64(n))
}

func (c *captureState) emitCancel(seq uint64, reason string) {
	// Always notify the brain when a capture ends without committing (idle
	// discard or user cancel) so the terminal leaves "recording" immediately.
	if reason == "speech" && seq == 0 {
		return
	}
	c.t.deps.e.emit("turn.cancel", map[string]any{
		"terminal_id": c.t.info.id, "seq": seq, "reason": reason,
	})
}

// stopCapture tears the active capture down and waits (bounded) for its
// goroutine to emit RecOpStop/RecOpCancel. Only then may the next RecOpStart be
// written, so a start never overtakes the previous stop on the wire.
func (t *Terminal) stopCapture() {
	if old := t.capture.active.Load(); old != nil {
		old.cancel(cancelSupersede)
		timer := time.NewTimer(captureStopWait)
		select {
		case <-old.done:
		case <-timer.C:
		case <-t.life.done:
		}
		timer.Stop()
	}
	// The board clears `recording` only after its audio task exits and reports
	// MsgRecEnd; a RecOpStart that lands earlier is rejected (REJECT_RECORD).
	t.awaitBoardRecEnd()
}

// noteCaptureStop records the session whose stop/cancel just left the edge.
func (t *Terminal) noteCaptureStop(session uint16) {
	c := &t.capture
	c.mu.Lock()
	c.stopSeq = session
	c.stopAt = time.Now()
	if c.ackCh == nil {
		c.ackCh = make(chan struct{})
	}
	c.mu.Unlock()
}

// noteBoardRecEnd runs on the TCP reader goroutine, so it never blocks: it
// records the acknowledged session and wakes any handoff waiting on it.
func (t *Terminal) noteBoardRecEnd(session uint16) {
	c := &t.capture
	c.mu.Lock()
	if c.ackSeq == 0 || int16(session-c.ackSeq) > 0 {
		c.ackSeq = session
	}
	if c.ackCh == nil {
		c.ackCh = make(chan struct{})
	}
	close(c.ackCh)
	c.ackCh = make(chan struct{})
	c.mu.Unlock()
}

// awaitBoardRecEnd waits up to captureRecEndWait for the board to acknowledge
// the most recent stop. Older stops are ignored so an idle capture opens at
// once instead of paying the wait every time.
func (t *Terminal) awaitBoardRecEnd() {
	c := &t.capture
	deadline := time.Now().Add(captureRecEndWait)
	for {
		c.mu.Lock()
		if c.stopSeq == 0 || time.Since(c.stopAt) > captureRecEndFresh ||
			int16(c.ackSeq-c.stopSeq) >= 0 {
			c.mu.Unlock()
			return
		}
		ch := c.ackCh
		if ch == nil {
			ch = make(chan struct{})
			c.ackCh = ch
		}
		c.mu.Unlock()
		wait := time.Until(deadline)
		if wait <= 0 {
			return
		}
		timer := time.NewTimer(wait)
		select {
		case <-ch:
			timer.Stop()
		case <-timer.C:
			return
		case <-t.life.done:
			timer.Stop()
			return
		}
	}
}

func (c *captureState) stopBoard() {
	if !c.boardStopped.CompareAndSwap(false, true) {
		return
	}
	op := uint8(proto.RecOpStop)
	switch cancelReason(c.reason.Load()) {
	case cancelUser, cancelSupersede:
		op = proto.RecOpCancel
	}
	c.t.ctrl(proto.MsgRecCtrl, proto.ProtoRecCtrl{Op: op, Session: c.session}.Encode())
	c.t.noteCaptureStop(c.session)
	c.t.capture.pending.CompareAndSwap(c, nil)
}

func (c *captureState) finish() {
	c.stopBoard()
	c.t.event(evCaptureDone, func(ev *termEvent) { ev.capture = c })
	c.cancelFn()
}

func (c *captureState) runDevice() {
	var pcm []byte
	start := time.Now()
	limit := time.Duration(c.seconds) * time.Second
	deadline := time.NewTimer(limit)
	defer deadline.Stop()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	c.t.deps.e.emit("capture.progress", map[string]any{
		"terminal_id": c.t.info.id, "capture_id": c.captureID, "remaining_s": c.seconds,
	})
	for {
		select {
		case <-c.ctx.Done():
			if cancelReason(c.reason.Load()) != cancelSupersede {
				c.writeWAV(pcm)
			}
			return
		case <-deadline.C:
			c.writeWAV(pcm)
			return
		case <-ticker.C:
			remaining := c.seconds - int(time.Since(start).Seconds())
			c.t.deps.e.emit("capture.progress", map[string]any{
				"terminal_id": c.t.info.id, "capture_id": c.captureID, "remaining_s": max(0, remaining),
			})
		case pkt := <-c.packets:
			pcm = append(pcm, pkt.pcm...)
			c.putSlot(pkt.pcm)
			if time.Since(start) >= limit {
				c.writeWAV(pcm)
				return
			}
		case reason := <-c.cancelCh:
			if reason != cancelSupersede {
				c.writeWAV(pcm)
			}
			return
		}
	}
}

func (c *captureState) writeWAV(pcm []byte) {
	err := writeWAVAtomic(c.outPath, pcm)
	fields := map[string]any{
		"terminal_id": c.t.info.id, "capture_id": c.captureID, "path": c.outPath,
		"seconds": pcmDuration(len(pcm)).Seconds(),
	}
	if err != nil {
		fields["error"] = err.Error()
	}
	c.t.deps.e.emit("capture.done", fields)
}

func writeWAVAtomic(path string, pcm []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	h := audio.WavHeader(len(pcm))
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err = f.Write(h[:]); err == nil {
		_, err = f.Write(pcm)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

var errNoSTT = errors.New("STT unavailable")

func (t *Terminal) transcribe(ctx context.Context, pcm []byte) (string, error) {
	stt := t.deps.e.models.transcriber()
	if stt == nil {
		return "", errNoSTT
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return stt.Transcribe(ctx, pcm)
}

func (t *Terminal) predict(pcm []byte) float32 {
	td := t.deps.e.models.turnDetector()
	if td == nil || len(pcm) < sampleRate/2*2 {
		return -1
	}
	p, err := td.PredictPCM16(pcm)
	if err != nil {
		return -1
	}
	return p
}

func (t *Terminal) recStartEvent(_ proto.ProtoRecStart) {
	if t.capture.active.Load() != nil {
		return
	}
	t.beginCapture()
}

func (t *Terminal) recEndEvent(m proto.ProtoRecEnd) {
	active := t.capture.active.Load()
	if active == nil || active.session != m.Session {
		// A late MsgRecEnd belongs to an earlier capture; it must never end the
		// window that is open now.
		return
	}
	if m.Cancelled != 0 {
		t.deps.e.logf("rec.end terminal=%s session=%d cancelled=1", t.info.id, m.Session)
		active.cancel(cancelUser)
	} else {
		active.cancel(cancelSend)
	}
}

func (t *Terminal) startDeviceCapture(cmd *ipcCommand) {
	c := newCapture(t, time.Duration(cmd.Seconds)*time.Second)
	c.device = true
	c.captureID = cmd.CaptureID
	c.outPath = cmd.OutPath
	c.seconds = cmd.Seconds
	t.openCapture(c)
}
