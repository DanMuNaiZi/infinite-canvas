package main

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

func TestAccountModelRoute(t *testing.T) {
	grant := grantPrefix + "a." + base64.RawURLEncoding.EncodeToString([]byte(`{"model_token_id":9,"sub":"7"}`)) + ".c"
	var active = true
	var owner = 7
	inspect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer "+grant || !active {
			w.WriteHeader(401)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "data": map[string]any{"user_id": owner, "expires_at": time.Now().Unix() + 60, "origin": origin}})
	}))
	defer inspect.Close()
	forwarded := 0
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded++
		if r.Header.Get("Authorization") != "Bearer sk-fixture" || r.URL.RawQuery != "alt=sse" || r.Header.Get("Cookie") != "" || r.Header.Get("X-Canvas-Session") != "" || r.Header.Get("X-Api-Key") != "" || r.Header.Get("X-Real-IP") != "192.0.2.9" || r.Header.Get("X-Forwarded-For") != "192.0.2.9" {
			t.Error("upstream request was not correctly bound")
		}
		w.Header().Set("Set-Cookie", "internal=test")
		_, _ = w.Write([]byte("ok"))
	}))
	defer primary.Close()
	target, _ := url.Parse(primary.URL)
	var missing bool
	relay := modelRelay{ingress: "test-ingress", inspect: inspect.URL, client: inspect.Client(), primary: target, keyFor: func(_ context.Context, id, token int) (string, error) {
		if id != 7 || token != 9 || missing {
			return "", sql.ErrNoRows
		}
		return "fixture", nil
	}}
	call := func(token, host string) (int, string) {
		r := httptest.NewRequest("GET", "http://example.test/v1/models?key=untrusted&alt=sse", nil)
		r.Header.Set("X-Site-Ingress", host)
		r.Header.Set("X-Real-IP", "192.0.2.9")
		r.Header.Set("Cookie", "browser=test")
		r.Header.Set("X-Api-Key", "browser")
		r.Header.Set("X-Canvas-Session", token)
		w := httptest.NewRecorder()
		relay.ServeHTTP(w, r)
		if w.Header().Get("Set-Cookie") != "" {
			t.Error("private header exposed")
		}
		return w.Code, w.Body.String()
	}
	if code, body := call(grant, "test-ingress"); code != 200 || body != "ok" {
		t.Fatalf("valid account got %d", code)
	}
	if code, _ := call(grant, "untrusted"); code != 403 {
		t.Fatal(code)
	}
	owner = 8
	if code, _ := call(grant, "test-ingress"); code != 401 {
		t.Fatal(code)
	}
	owner = 7
	missing = true
	if code, _ := call(grant, "test-ingress"); code != 401 {
		t.Fatal(code)
	}
	missing = false
	active = false
	if code, _ := call(grant, "test-ingress"); code != 401 {
		t.Fatal(code)
	}
	if forwarded != 1 {
		t.Fatalf("upstream received %d requests", forwarded)
	}
}
