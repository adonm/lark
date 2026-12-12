//go:build !linux

package edge

import (
	"net"
	"time"
)

func setTCPUserTimeout(_ *net.TCPConn, _ time.Duration) {}
