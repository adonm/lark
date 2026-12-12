package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

var otaHostRE = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]+)?$`)
var tokenRE = regexp.MustCompile(`^[!-~]{8,256}$`)

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

type otaBoardSpec struct {
	buildDir  string
	imageName string
	boardName string
}

var otaBoards = map[string]otaBoardSpec{
	"vocat": {buildDir: "build", imageName: "lark.bin", boardName: "esp-vocat"},
	"box3":  {buildDir: "build-box3", imageName: "lark_box3.bin", boardName: "esp-box-3"},
}

type otaStatus struct {
	Board            string `json:"board"`
	Firmware         string `json:"firmware"`
	RunningPartition string `json:"running_partition"`
	Connected        bool   `json:"connected"`
	OTAPending       bool   `json:"ota_pending"`
}

func runOTA(args []string) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	stdout, stderr := io.Writer(os.Stdout), io.Writer(os.Stderr)
	fs := flag.NewFlagSet("ota", flag.ContinueOnError)
	fs.SetOutput(stderr)
	noBuild := fs.Bool("no-build", false, "skip firmware build")
	board := fs.String("board", env("BOARD", "vocat"), "target board (vocat or box3)")
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: lark ota [--no-build] [--board vocat|box3] <ip_or_host>")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if fs.NArg() != 1 {
		fs.Usage()
		return errors.New("expected <ip_or_host>")
	}
	host := fs.Arg(0)
	if !otaHostRE.MatchString(host) {
		return fmt.Errorf("invalid host %q", host)
	}
	spec, ok := otaBoards[*board]
	if !ok {
		return fmt.Errorf("unknown board %q (expected vocat or box3)", *board)
	}
	token, err := loadOTAToken()
	if err != nil {
		return err
	}
	baseURL := "http://" + host
	dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 15 * time.Second}
	client := &http.Client{
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           dialer.DialContext,
			ResponseHeaderTimeout: 60 * time.Second,
			IdleConnTimeout:       30 * time.Second,
		},
	}
	defer client.CloseIdleConnections()
	pollClient := &http.Client{
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
			ResponseHeaderTimeout: 3 * time.Second,
			DisableKeepAlives:     true,
		},
	}
	defer pollClient.CloseIdleConnections()

	before, _, err := fetchOTAStatus(ctx, client, baseURL+"/status", 5*time.Second)
	if err != nil {
		return err
	}
	if before.Board != spec.boardName {
		actual := before.Board
		if actual == "" {
			actual = "unknown board"
		}
		return fmt.Errorf("OTA refused: expected %s, got %s", spec.boardName, actual)
	}

	repo, err := repoRoot()
	if err != nil {
		return err
	}
	if !*noBuild {
		cmd := exec.CommandContext(ctx, filepath.Join(repo, "scripts/build.sh"), *board)
		cmd.Stdout = stdout
		cmd.Stderr = stderr
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("firmware build failed: %w", err)
		}
	}

	imagePath := filepath.Join(repo, "firmware", spec.buildDir, spec.imageName)
	version, size, err := espImageVersion(imagePath)
	if err != nil {
		return err
	}
	if err := uploadOTAImage(ctx, client, baseURL+"/ota/upload", token, imagePath, size, stdout); err != nil {
		return err
	}
	return waitOTAConfirm(ctx, pollClient, baseURL+"/status", spec.boardName, before.RunningPartition, version, 60, time.Second, stdout)
}

func loadOTAToken() (string, error) {
	if token := os.Getenv("LARK_TOKEN"); token != "" {
		if !tokenRE.MatchString(token) {
			return "", errors.New("invalid LARK_TOKEN")
		}
		return token, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	envPath := filepath.Join(env("XDG_CONFIG_HOME", filepath.Join(home, ".config")), "lark", "lark.env")
	f, err := os.Open(envPath)
	if err != nil {
		return "", fmt.Errorf("set LARK_TOKEN or add it to %s: %w", envPath, err)
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		line := strings.TrimSpace(s.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "export") && len(line) > 6 && (line[6] == ' ' || line[6] == '\t') {
			line = strings.TrimSpace(line[6:])
		}
		key, raw, ok := strings.Cut(line, "=")
		if !ok || strings.TrimSpace(key) != "LARK_TOKEN" {
			continue
		}
		val := strings.TrimSpace(raw)
		if len(val) >= 2 && (val[0] == '\'' || val[0] == '"') && val[len(val)-1] == val[0] {
			val = val[1 : len(val)-1]
		}
		if !tokenRE.MatchString(val) {
			return "", fmt.Errorf("invalid LARK_TOKEN in %s", envPath)
		}
		return val, nil
	}
	if err := s.Err(); err != nil {
		return "", err
	}
	return "", fmt.Errorf("set LARK_TOKEN or add it to %s", envPath)
}

func repoRoot() (string, error) {
	project, err := filepath.Abs(env("LARK_REPO_DIR", "."))
	if err != nil {
		return "", err
	}
	if os.Getenv("LARK_REPO_DIR") == "" && filepath.Base(project) == "lark" {
		if _, err := os.Stat(filepath.Join(project, "firmware")); err != nil {
			project = filepath.Dir(project)
		}
	}
	return project, nil
}

func espImageVersion(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, fmt.Errorf("firmware image not found: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", 0, err
	}
	var header [80]byte
	if _, err := io.ReadFull(f, header[:]); err != nil {
		return "", 0, errors.New("missing ESP-IDF app image descriptor")
	}
	// ESP-IDF image header (24), first segment header (8), app description magic (4).
	if header[0] != 0xe9 || !bytes.Equal(header[32:36], []byte{0x32, 0x54, 0xcd, 0xab}) {
		return "", 0, errors.New("missing ESP-IDF app image descriptor")
	}
	raw := header[48:80]
	if i := bytes.IndexByte(raw, 0); i >= 0 {
		raw = raw[:i]
	}
	version := string(raw)
	if version == "" {
		return "", 0, errors.New("invalid firmware version in app image")
	}
	for i := 0; i < len(version); i++ {
		if version[i] < 0x20 || version[i] > 0x7e {
			return "", 0, errors.New("invalid firmware version in app image")
		}
	}
	return version, info.Size(), nil
}

func fetchOTAStatus(ctx context.Context, client *http.Client, url string, timeout time.Duration) (otaStatus, []byte, error) {
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, url, nil)
	if err != nil {
		return otaStatus{}, nil, err
	}
	res, err := client.Do(req)
	if err != nil {
		return otaStatus{}, nil, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if err != nil {
		return otaStatus{}, nil, err
	}
	if res.StatusCode != http.StatusOK {
		return otaStatus{}, nil, fmt.Errorf("GET %s: HTTP %d: %s", url, res.StatusCode, strings.TrimSpace(string(body)))
	}
	var status otaStatus
	if err := json.Unmarshal(body, &status); err != nil {
		return otaStatus{}, nil, fmt.Errorf("decode %s: %w", url, err)
	}
	return status, bytes.TrimSpace(body), nil
}

type otaProgressReader struct {
	r      io.Reader
	total  int64
	read   int64
	last   time.Time
	lastN  int64
	out    io.Writer
	logged bool
}

func (p *otaProgressReader) Read(b []byte) (int, error) {
	n, err := p.r.Read(b)
	if n > 0 {
		p.read += int64(n)
		now := time.Now()
		if p.out != nil && (p.read >= p.total || now.Sub(p.last) >= 2*time.Second || p.read-p.lastN >= 256<<10) {
			p.last = now
			p.lastN = p.read
			p.logged = true
			pct := 100.0
			if p.total > 0 {
				pct = 100 * float64(p.read) / float64(p.total)
			}
			fmt.Fprintf(p.out, "ota upload: %d/%d bytes (%.0f%%)\n", p.read, p.total, pct)
		}
	}
	return n, err
}

func uploadOTAImage(ctx context.Context, client *http.Client, url, token, imagePath string, size int64, out io.Writer) error {
	f, err := os.Open(imagePath)
	if err != nil {
		return err
	}
	defer f.Close()
	if out != nil {
		fmt.Fprintf(out, "ota upload: %s (%d bytes)\n", filepath.Base(imagePath), size)
	}
	reqCtx, cancel := context.WithTimeout(ctx, 180*time.Second)
	defer cancel()
	bodyReader := &otaProgressReader{r: f, total: size, last: time.Now(), out: out}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, url, bodyReader)
	if err != nil {
		return err
	}
	req.ContentLength = size
	req.Header.Set("X-Lark-Token", token)
	req.Header.Set("Content-Type", "application/octet-stream")
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 16<<10))
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("POST %s: HTTP %d: %s", url, res.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

func waitOTAConfirm(ctx context.Context, client *http.Client, url, boardName, beforeSlot, version string, attempts int, interval time.Duration, stdout io.Writer) error {
	var lastErr error
	var lastRaw string
	for range attempts {
		status, raw, err := fetchOTAStatus(ctx, client, url, 2*time.Second)
		if err != nil {
			lastErr = err
		} else {
			lastErr = nil
			lastRaw = string(raw)
			if status.Board == boardName &&
				status.Firmware == version &&
				status.Connected &&
				!status.OTAPending &&
				status.RunningPartition != beforeSlot &&
				(status.RunningPartition == "ota_0" || status.RunningPartition == "ota_1") {
				fmt.Fprintln(stdout, string(raw))
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(interval):
		}
	}
	if lastRaw != "" {
		return fmt.Errorf("device did not confirm firmware %s on a different OTA partition with a daemon connection (%s): last status: %s", version, url, lastRaw)
	}
	if lastErr != nil {
		return fmt.Errorf("device did not confirm firmware %s on a different OTA partition with a daemon connection (%s): last error: %v", version, url, lastErr)
	}
	return fmt.Errorf("device did not confirm firmware %s on a different OTA partition with a daemon connection: %s", version, url)
}
