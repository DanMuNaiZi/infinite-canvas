// The parallel site validates canvas sessions on the upgraded dashboard and
// forwards model requests to the primary gateway, which owns quota reservations.
package main

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"

	_ "github.com/go-sql-driver/mysql"
)

const origin = "https://aaawinn.xyz:3001"
const grantPrefix = "canvas_grant_"

type grantInfo struct {
	Success bool `json:"success"`
	Data    struct {
		Owner   int    `json:"user_id"`
		Origin  string `json:"origin"`
		Expires int64  `json:"expires_at"`
	} `json:"data"`
}

type modelRelay struct {
	ingress string
	inspect string
	primary *url.URL
	client  *http.Client
	keyFor  func(context.Context, int, int) (string, error)
}

func fail(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"message": message}})
}

func (m *modelRelay) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if subtle.ConstantTimeCompare([]byte(m.ingress), []byte(r.Header.Get("X-Site-Ingress"))) != 1 {
		fail(w, http.StatusForbidden, "Untrusted ingress")
		return
	}
	ip := net.ParseIP(r.Header.Get("X-Real-IP"))
	if ip == nil || (r.Header.Get("Origin") != "" && r.Header.Get("Origin") != origin) {
		fail(w, http.StatusForbidden, "Invalid request origin")
		return
	}
	path := r.URL.Path
	if !(strings.HasPrefix(path, "/v1/") || strings.HasPrefix(path, "/v1beta/")) || strings.ContainsAny(path, "\\%?#\r\n") || strings.Contains(strings.ToLower(r.URL.EscapedPath()), "%2f") || strings.Contains(path, "//") {
		fail(w, http.StatusBadRequest, "Invalid model route")
		return
	}
	for part := range strings.SplitSeq(path, "/") {
		if part == "." || part == ".." {
			fail(w, 400, "Invalid model route")
			return
		}
	}
	switch r.Method {
	case "GET", "HEAD", "POST", "DELETE", "PUT", "PATCH":
	default:
		fail(w, 405, "Unsupported method")
		return
	}
	values := r.Header.Values("X-Canvas-Session")
	if len(values) != 1 || !strings.HasPrefix(values[0], grantPrefix) {
		fail(w, 401, "Canvas session required")
		return
	}
	// The dashboard verifies the signature, audience, expiry, account status
	// and live login session before this service reads the bound token ID.
	req, err := http.NewRequestWithContext(r.Context(), "POST", m.inspect, nil)
	if err != nil {
		fail(w, 502, "Dashboard unavailable")
		return
	}
	req.Header.Set("Authorization", "Bearer "+values[0])
	req.Header.Set("X-Real-IP", ip.String())
	req.Header.Set("X-Forwarded-For", ip.String())
	check, err := m.client.Do(req)
	if err != nil {
		fail(w, 502, "Dashboard unavailable")
		return
	}
	var verified grantInfo
	decodeErr := json.NewDecoder(io.LimitReader(check.Body, 8192)).Decode(&verified)
	check.Body.Close()
	if check.StatusCode == http.StatusTooManyRequests {
		if retry := check.Header.Get("Retry-After"); retry != "" {
			w.Header().Set("Retry-After", retry)
		}
		fail(w, http.StatusTooManyRequests, "Dashboard busy")
		return
	}
	if check.StatusCode >= 500 {
		fail(w, 503, "Dashboard unavailable")
		return
	}
	if check.StatusCode != 200 || decodeErr != nil || !verified.Success || verified.Data.Owner <= 0 || verified.Data.Origin != origin || verified.Data.Expires <= time.Now().Unix() {
		w.Header().Set("X-Canvas-Session-Invalid", "1")
		fail(w, 401, "Canvas session expired")
		return
	}
	parts := strings.Split(strings.TrimPrefix(values[0], grantPrefix), ".")
	if len(parts) != 3 {
		fail(w, 401, "Invalid session")
		return
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	var binding struct {
		Token int `json:"model_token_id"`
		Owner int `json:"sub,string"`
	}
	if err != nil || json.Unmarshal(payload, &binding) != nil || binding.Owner != verified.Data.Owner || binding.Token <= 0 {
		fail(w, 401, "No active personal model token")
		return
	}
	key, err := m.keyFor(r.Context(), verified.Data.Owner, binding.Token)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 401, "No active personal model token")
		return
	}
	if err != nil {
		fail(w, 503, "Model service unavailable")
		return
	}
	if key == "" || strings.ContainsAny(key, "\r\n") {
		fail(w, 401, "Invalid model token")
		return
	}
	// Build the complete outbound credential set from trusted state.
	// Discard browser keys, cookies, forwarding headers and query credentials.
	proxy := httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(m.primary)
			p.Out.Header = make(http.Header)
			for _, name := range []string{"Accept", "Content-Type", "Anthropic-Version", "Anthropic-Beta", "OpenAI-Beta"} {
				if value := p.In.Header.Get(name); value != "" {
					p.Out.Header.Set(name, value)
				}
			}
			p.Out.Header.Set("Authorization", "Bearer sk-"+key)
			if p.Out.Header.Get("Anthropic-Version") != "" {
				p.Out.Header.Set("X-Api-Key", "sk-"+key)
			}
			p.Out.Header.Set("X-Forwarded-For", ip.String())
			p.Out.Header.Set("X-Real-IP", ip.String())
			q := p.In.URL.Query()
			for param := range q {
				if param != "alt" && param != "pageSize" && param != "pageToken" {
					q.Del(param)
				}
			}
			p.Out.URL.RawQuery = q.Encode()
		},
		ModifyResponse: func(res *http.Response) error {
			if res.StatusCode >= 300 && res.StatusCode < 400 {
				return errors.New("unexpected redirect")
			}
			allowed := make(http.Header)
			for _, name := range []string{"Content-Type", "Content-Encoding", "Retry-After", "X-Request-Id"} {
				if value := res.Header.Get(name); value != "" {
					allowed.Set(name, value)
				}
			}
			allowed.Set("Cache-Control", "no-store")
			allowed.Set("X-Accel-Buffering", "no")
			res.Header = allowed
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { fail(w, 502, "Model service unavailable") },
		ErrorLog:     log.New(io.Discard, "", 0),
	}
	proxy.ServeHTTP(w, r)
}

func main() {
	secret := os.Getenv("INGRESS_SECRET")
	if len(secret) < 32 {
		log.Fatal("missing ingress configuration")
	}
	db, err := sql.Open("mysql", os.Getenv("RELAY_DSN"))
	if err != nil {
		log.Fatal("invalid database configuration")
	}
	defer db.Close()
	db.SetMaxIdleConns(2)
	db.SetMaxOpenConns(10)
	const lookup = "SELECT `key` FROM tokens WHERE user_id=? AND id=? AND status=1 AND deleted_at IS NULL AND (expired_time=-1 OR expired_time>=UNIX_TIMESTAMP())"
	target, _ := url.Parse("http://new-api:3000")
	handler := &modelRelay{ingress: secret, inspect: "http://gateway:3000/api/canvas/introspect", primary: target,
		client: &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		keyFor: func(ctx context.Context, owner, id int) (string, error) {
			var key string
			err := db.QueryRowContext(ctx, lookup, owner, id).Scan(&key)
			return key, err
		},
	}
	srv := &http.Server{Addr: ":3000", Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(srv.ListenAndServe())
}
