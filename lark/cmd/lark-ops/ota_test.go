package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLoadOTATokenAcceptsExport(t *testing.T) {
	cases := []struct {
		name    string
		content string
		want    string
	}{
		{"plain", "LARK_TOKEN=secret-token-123\n", "secret-token-123"},
		{"export space", "# comment\nexport LARK_TOKEN=\"secret-token-456\"\n", "secret-token-456"},
		{"export tab", "export\tLARK_TOKEN='secret-token-789'\n", "secret-token-789"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfgDir := t.TempDir()
			larkDir := filepath.Join(cfgDir, "lark")
			if err := os.MkdirAll(larkDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(larkDir, "lark.env"), []byte(tc.content), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("LARK_TOKEN", "")
			t.Setenv("XDG_CONFIG_HOME", cfgDir)
			got, err := loadOTAToken()
			if err != nil {
				t.Fatalf("loadOTAToken: %v", err)
			}
			if got != tc.want {
				t.Fatalf("loadOTAToken = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestWaitOTAConfirmIncludesLastStatusAndError(t *testing.T) {
	statusSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"board":"esp-vocat","firmware":"0.1.0","running_partition":"ota_0","connected":true,"ota_pending":false}`))
	}))
	defer statusSrv.Close()

	var out bytes.Buffer
	err := waitOTAConfirm(context.Background(), statusSrv.Client(), statusSrv.URL, "esp-vocat", "ota_0", "0.2.0", 2, time.Millisecond, &out)
	if err == nil {
		t.Fatal("expected timeout error")
	}
	if !strings.Contains(err.Error(), `"firmware":"0.1.0"`) {
		t.Fatalf("error missing last status: %v", err)
	}

	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "rebooting", http.StatusServiceUnavailable)
	}))
	defer errSrv.Close()

	err = waitOTAConfirm(context.Background(), errSrv.Client(), errSrv.URL, "esp-vocat", "ota_0", "0.2.0", 2, time.Millisecond, &out)
	if err == nil {
		t.Fatal("expected timeout error on 503")
	}
	if !strings.Contains(err.Error(), "HTTP 503") {
		t.Fatalf("error missing last error: %v", err)
	}
}

func TestUploadOTAImageLogsProgress(t *testing.T) {
	var gotLen int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		buf := new(bytes.Buffer)
		_, _ = buf.ReadFrom(r.Body)
		gotLen = buf.Len()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	img := filepath.Join(t.TempDir(), "lark.bin")
	data := bytes.Repeat([]byte("A"), 4096)
	if err := os.WriteFile(img, data, 0o600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := uploadOTAImage(context.Background(), srv.Client(), srv.URL, "secret-token-123", img, int64(len(data)), &out); err != nil {
		t.Fatalf("uploadOTAImage: %v", err)
	}
	if gotLen != len(data) {
		t.Fatalf("uploaded %d bytes, want %d", gotLen, len(data))
	}
	if !strings.Contains(out.String(), "100%") {
		t.Fatalf("expected upload progress output, got %q", out.String())
	}
}
