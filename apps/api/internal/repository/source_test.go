package repository

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"auto-novel/internal/domain"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

func TestSourceStore(t *testing.T) {
	root := t.TempDir()
	store, err := NewSourceStore(root)
	if err != nil {
		t.Fatal(err)
	}
	src, err := store.Save("../../orig.txt", strings.NewReader("original"))
	if err != nil {
		t.Fatal(err)
	}
	if src.Name != "orig.txt" || strings.ContainsAny(src.Path, `/\`) || !strings.HasSuffix(src.Path, ".txt") || src.Size != 8 {
		t.Fatal(src)
	}
	f, err := store.Open(src)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(f)
	f.Close()
	if err != nil || string(data) != "original" {
		t.Fatal(err, string(data))
	}
	if _, err := store.Open(domain.Source{Path: "../outside"}); err == nil {
		t.Fatal("outside source root")
	}
	if err := store.Discard(src); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Save("empty.txt", strings.NewReader("")); !errors.Is(err, domain.ErrInvalidVolume) {
		t.Fatal(err)
	}
	if files, err := os.ReadDir(root); err != nil || len(files) != 0 {
		t.Fatalf("leftovers %v: %v", files, err)
	}
}

func TestSharedBucketConditionalImage(t *testing.T) {
	const key = "wenku/volume-a/abc.png"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/shared/"+key {
			t.Errorf("wrong bucket or prefix: %s", r.URL.Path)
		}
		switch r.Method {
		case "PUT":
			if r.Header.Get("If-None-Match") != "*" {
				t.Error("unconditional PUT")
			}
			w.WriteHeader(412)
			io.WriteString(w, "<Error><Code>PreconditionFailed</Code></Error>")
		case "HEAD":
			w.Header().Set("Content-Length", "3")
			w.Header().Set("Content-Type", "image/png")
		default:
			t.Error(r.Method)
		}
	}))
	defer server.Close()
	client := s3.NewFromConfig(aws.Config{Region: "auto", Credentials: credentials.NewStaticCredentialsProvider("test", "test", "")}, func(o *s3.Options) { o.BaseEndpoint = aws.String(server.URL); o.UsePathStyle = true })
	repo, err := NewObjectRepository(client, "shared", "https://cdn.example.org/assets/")
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.PutImage(context.Background(), key, "image/png", []byte("123")); err != nil {
		t.Fatal(err)
	}
	if err := repo.PutImage(context.Background(), key, "image/png", []byte("bad size")); err == nil {
		t.Fatal("metadata mismatch accepted")
	}
	if repo.PublicURL(key) != "https://cdn.example.org/assets/"+key {
		t.Fatal(repo.PublicURL(key))
	}
}
