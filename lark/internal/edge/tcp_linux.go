//go:build linux

package edge

import (
	"net"
	"syscall"
	"time"
)

// TCP_USER_TIMEOUT is 18 (0x12) on Linux.
const tcpUserTimeout = 0x12

func setTCPUserTimeout(tc *net.TCPConn, d time.Duration) {
	raw, err := tc.SyscallConn()
	if err != nil {
		return
	}
	ms := int(d / time.Millisecond)
	_ = raw.Control(func(fd uintptr) {
		_ = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_TCP, tcpUserTimeout, ms)
	})
}
