package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	_ "time/tzdata"

	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

const (
	appVersion         = "0.3.1"
	defaultStateDir    = "/data/adb/altdb/tailscale"
	defaultSocket      = "/data/adb/altdb/transport.sock"
	defaultPort        = 5555
	maxConcurrentConns = 32
	connectTimeout     = 5 * time.Second
	keepAlivePeriod    = 120 * time.Second // 降低蜂窝网络下空闲唤醒频率
	maxLogBytes        = 512 * 1024      // 单文件上限 512 KiB，保留一份 .prev 轮转文件
)

type statusInfo struct {
	Version     string  `json:"version"`
	State       string  `json:"state"`
	PID         int     `json:"pid"`
	IPv4        *string `json:"ipv4"`
	IPv6        *string `json:"ipv6"`
	AuthURL     *string `json:"auth_url"`
	Port        int     `json:"port"`
	Socket      string  `json:"socket"`
	ActiveConns int     `json:"active_conns"`
	Error       *string `json:"error"`
	UpdatedAt   int64   `json:"updated_at"`
}

// rotatingLogWriter 线程安全地写入日志文件，超出 maxBytes 时自动轮转为 path.prev。
type rotatingLogWriter struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	file     *os.File
	size     int64
}

func newRotatingLogWriter(path string, maxBytes int64) (*rotatingLogWriter, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	w := &rotatingLogWriter{
		path:     path,
		maxBytes: maxBytes,
	}
	if err := w.openLocked(); err != nil {
		return nil, err
	}
	return w, nil
}

func (w *rotatingLogWriter) openLocked() error {
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return err
	}
	w.file = f
	w.size = info.Size()
	return nil
}

func (w *rotatingLogWriter) rotateLocked() error {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
	}
	_ = os.Rename(w.path, w.path+".prev")
	w.size = 0
	return w.openLocked()
}

func (w *rotatingLogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.file == nil {
		if err := w.openLocked(); err != nil {
			return 0, err
		}
	}
	if w.maxBytes > 0 && w.size > 0 && w.size+int64(len(p)) > w.maxBytes {
		if err := w.rotateLocked(); err != nil {
			return 0, err
		}
	}
	n, err := w.file.Write(p)
	w.size += int64(n)
	return n, err
}

func (w *rotatingLogWriter) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.file == nil {
		return nil
	}
	err := w.file.Close()
	w.file = nil
	return err
}

// configureLocalTimezone 按 TZ 环境变量或 Android 系统属性 persist.sys.timezone 设置本地时区。
func configureLocalTimezone() {
	tz := strings.TrimSpace(os.Getenv("TZ"))
	if tz == "" {
		if out, err := exec.Command("getprop", "persist.sys.timezone").Output(); err == nil {
			tz = strings.TrimSpace(string(out))
		}
	}
	if tz == "" {
		return
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return
	}
	time.Local = loc
	_ = os.Setenv("TZ", tz)
}

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func writeStatus(stateDir string, st statusInfo) {
	st.UpdatedAt = time.Now().Unix()
	data, err := json.Marshal(st)
	if err != nil {
		return
	}
	target := filepath.Join(stateDir, "status.json")
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, target)
}

// Android lacks /etc/resolv.conf, so route DNS queries through public resolvers
// when the default resolver cannot find a local configuration.
func configureAndroidResolver() {
	if _, err := os.Stat("/etc/resolv.conf"); err == nil {
		return
	}
	resolvers := []string{"223.5.5.5:53", "119.29.29.29:53", "8.8.8.8:53"}
	dialer := &net.Dialer{Timeout: 3 * time.Second}
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			var lastErr error
			for _, addr := range resolvers {
				conn, err := dialer.DialContext(ctx, network, addr)
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			return nil, lastErr
		},
	}
}

func readAuthKey(path string) string {
	if path == "" {
		return ""
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func proxyConn(ctx context.Context, src net.Conn, target string, sem chan struct{}) {
	defer func() {
		<-sem
		_ = src.Close()
	}()

	if tc, ok := src.(*net.TCPConn); ok {
		_ = tc.SetKeepAlive(true)
		_ = tc.SetKeepAlivePeriod(keepAlivePeriod)
	}

	network := "unix"
	if !strings.HasPrefix(target, "/") && strings.Contains(target, ":") {
		network = "tcp"
	}

	dialer := net.Dialer{Timeout: connectTimeout}
	dst, err := dialer.DialContext(ctx, network, target)
	if err != nil {
		return
	}
	defer func() { _ = dst.Close() }()

	var wg sync.WaitGroup
	wg.Add(2)
	pipe := func(to net.Conn, from net.Conn) {
		defer wg.Done()
		_, _ = io.Copy(to, from)
		if cw, ok := to.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		}
	}
	go pipe(dst, src)
	go pipe(src, dst)
	wg.Wait()
}

func runStatus(stateDir string, port int, socket string) {
	target := filepath.Join(stateDir, "status.json")
	if data, err := os.ReadFile(target); err == nil {
		fmt.Println(string(data))
		return
	}
	st := statusInfo{
		Version:   appVersion,
		State:     "stopped",
		PID:       0,
		Port:      port,
		Socket:    socket,
		UpdatedAt: time.Now().Unix(),
	}
	data, _ := json.Marshal(st)
	fmt.Println(string(data))
}

func tsnetLogf(format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	if strings.Contains(msg, "[v1]") ||
		strings.Contains(msg, "[v2]") ||
		strings.Contains(msg, "netcheck:") ||
		strings.Contains(msg, "Accept: TCP") {
		return
	}
	log.Print(msg)
}

func runServe(stateDir, socket, hostname, authKeyFile, logFile string, port int) error {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(stateDir, 0o700)

	if logFile != "" {
		lw, err := newRotatingLogWriter(logFile, maxLogBytes)
		if err != nil {
			return err
		}
		defer func() { _ = lw.Close() }()
		log.SetOutput(lw)
	}

	tsDir := filepath.Join(stateDir, "tsnet")
	if err := os.MkdirAll(tsDir, 0o700); err != nil {
		return err
	}
	_ = os.Chmod(tsDir, 0o700)
	// Avoid Tailscale's logpolicy warning about read-only "/.cache/Tailscale" on Android.
	_ = os.Setenv("XDG_CACHE_HOME", tsDir)

	configureAndroidResolver()

	pid := os.Getpid()
	writeStatus(stateDir, statusInfo{
		Version: appVersion,
		State:   "starting",
		PID:     pid,
		Port:    port,
		Socket:  socket,
	})

	if hostname == "" {
		hostname = "altdb-android"
	}

	srv := &tsnet.Server{
		Dir:      tsDir,
		Hostname: hostname,
		AuthKey:  readAuthKey(authKeyFile),
		Logf:     tsnetLogf,
	}
	defer func() { _ = srv.Close() }()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	lc, err := srv.LocalClient()
	if err != nil {
		errMsg := err.Error()
		writeStatus(stateDir, statusInfo{
			Version: appVersion,
			State:   "error",
			PID:     pid,
			Port:    port,
			Socket:  socket,
			Error:   &errMsg,
		})
		return err
	}

	// Watch the IPN bus for auth URLs so WebUI can display the login link once.
	go func() {
		watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState)
		if err != nil {
			return
		}
		defer func() { _ = watcher.Close() }()

		var lastAuthURL string
		for {
			n, err := watcher.Next()
			if err != nil {
				return
			}
			if n.BrowseToURL != nil && *n.BrowseToURL != "" && *n.BrowseToURL != lastAuthURL {
				lastAuthURL = *n.BrowseToURL
				log.Printf("altdb-ts auth required: %s", lastAuthURL)
				writeStatus(stateDir, statusInfo{
					Version: appVersion,
					State:   "needs_login",
					PID:     pid,
					AuthURL: strPtr(lastAuthURL),
					Port:    port,
					Socket:  socket,
				})
			}
		}
	}()

	st, err := srv.Up(ctx)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			writeStatus(stateDir, statusInfo{
				Version: appVersion,
				State:   "stopped",
				PID:     0,
				Port:    port,
				Socket:  socket,
			})
			return nil
		}
		errMsg := err.Error()
		writeStatus(stateDir, statusInfo{
			Version: appVersion,
			State:   "error",
			PID:     pid,
			Port:    port,
			Socket:  socket,
			Error:   &errMsg,
		})
		return err
	}

	var ipv4, ipv6 string
	for _, ip := range st.TailscaleIPs {
		if ip.Is4() && ipv4 == "" {
			ipv4 = ip.String()
		} else if ip.Is6() && ipv6 == "" {
			ipv6 = ip.String()
		}
	}

	ln, err := srv.Listen("tcp", fmt.Sprintf(":%d", port))
	if err != nil {
		errMsg := err.Error()
		writeStatus(stateDir, statusInfo{
			Version: appVersion,
			State:   "error",
			PID:     pid,
			IPv4:    strPtr(ipv4),
			IPv6:    strPtr(ipv6),
			Port:    port,
			Socket:  socket,
			Error:   &errMsg,
		})
		return err
	}
	defer func() { _ = ln.Close() }()

	var activeConns atomic.Int32
	var statusMu sync.Mutex
	updateRunningStatus := func() {
		statusMu.Lock()
		defer statusMu.Unlock()
		writeStatus(stateDir, statusInfo{
			Version:     appVersion,
			State:       "running",
			PID:         pid,
			IPv4:        strPtr(ipv4),
			IPv6:        strPtr(ipv6),
			Port:        port,
			Socket:      socket,
			ActiveConns: int(activeConns.Load()),
		})
	}
	updateRunningStatus()
	log.Printf("altdb-ts %s listening on %s:%d -> %s (tz=%s, keepalive=%s)", appVersion, ipv4, port, socket, time.Local.String(), keepAlivePeriod)

	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()

	sem := make(chan struct{}, maxConcurrentConns)
	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				break
			}
			time.Sleep(200 * time.Millisecond)
			continue
		}
		select {
		case sem <- struct{}{}:
			activeConns.Add(1)
			updateRunningStatus()
			go func(c net.Conn) {
				defer func() {
					activeConns.Add(-1)
					updateRunningStatus()
				}()
				proxyConn(ctx, c, socket, sem)
			}(conn)
		default:
			_ = conn.Close()
		}
	}

	writeStatus(stateDir, statusInfo{
		Version: appVersion,
		State:   "stopped",
		PID:     0,
		IPv4:    strPtr(ipv4),
		IPv6:    strPtr(ipv6),
		Port:    port,
		Socket:  socket,
	})
	return nil
}

func main() {
	configureLocalTimezone()

	if len(os.Args) < 2 || os.Args[1] == "--version" || os.Args[1] == "-V" || os.Args[1] == "version" {
		fmt.Printf("altdb-ts %s\n", appVersion)
		return
	}

	subcmd := os.Args[1]
	fs := flag.NewFlagSet(subcmd, flag.ExitOnError)
	stateDir := fs.String("state-dir", defaultStateDir, "state directory")
	socket := fs.String("socket", defaultSocket, "target unix socket or host:port")
	port := fs.Int("port", defaultPort, "tailnet listen port")
	hostname := fs.String("hostname", "", "tailscale node hostname")
	authKeyFile := fs.String("auth-key-file", "", "optional auth key file")
	logFile := fs.String("log-file", "", "optional rotating log file path")
	_ = fs.Parse(os.Args[2:])

	switch subcmd {
	case "status":
		runStatus(*stateDir, *port, *socket)
	case "serve":
		if err := runServe(*stateDir, *socket, *hostname, *authKeyFile, *logFile, *port); err != nil {
			log.Printf("altdb-ts error: %v", err)
			fmt.Fprintf(os.Stderr, "altdb-ts error: %v\n", err)
			os.Exit(1)
		}
	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n", subcmd)
		os.Exit(2)
	}
}
