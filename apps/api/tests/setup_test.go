//go:build integration

package tests

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strconv"
	"testing"
	"time"

	"auto-novel/internal/httpx"
	"auto-novel/internal/infra"
)

var testDB *sql.DB

func TestMain(m *testing.M) {
	// Never fall back to the API database: these tests truncate tables.
	port, err := strconv.Atoi(os.Getenv("TEST_DB_PORT"))
	if err != nil || port < 1 || port > 65535 || os.Getenv("TEST_DB_NAME") != "auto_novel_test" {
		fmt.Fprintln(os.Stderr, "run integration tests with ./script/test_integration.sh from apps/api")
		os.Exit(1)
	}
	testDB, err = infra.NewSQLDB(os.Getenv("TEST_DB_HOST"), port, os.Getenv("TEST_DB_USER"), os.Getenv("TEST_DB_PASSWORD"), os.Getenv("TEST_DB_NAME"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	err = testDB.PingContext(ctx)
	cancel()
	if err != nil {
		fmt.Fprintln(os.Stderr, "integration database unavailable:", err)
		os.Exit(1)
	}
	httpx.AccessTokenSecret = "integration-tests-only"
	code := m.Run()
	if err := testDB.Close(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		code = 1
	}
	os.Exit(code)
}

// The suite shares one disposable database; cases must not use t.Parallel.
func resetDatabase(t *testing.T) {
	t.Helper()
	if _, err := testDB.ExecContext(t.Context(), `TRUNCATE banner, wenku_chapter_translation,
		wenku_chapter, wenku_legacy_volume, wenku_volume RESTART IDENTITY`); err != nil {
		t.Fatal(err)
	}
}
