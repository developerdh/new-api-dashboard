package main

import (
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestBackgroundRules(t *testing.T) {
	cases := []struct {
		name    string
		headers http.Header
		want    bool
	}{
		{
			name:    "WorkBuddy 话题标题生成命中",
			headers: http.Header{"X-Agent-Purpose": {"conversation_topic"}, "X-Conversation-ID": {"topic-conv"}},
			want:    true,
		},
		{
			name:    "WorkBuddy 普通对话不命中",
			headers: http.Header{"X-Agent-Purpose": {"conversation"}, "X-Conversation-ID": {"real-conv"}},
			want:    false,
		},
		{
			name:    "ZCode 标题生成命中，即使带会话 ID",
			headers: http.Header{"X-Zcode-Query-Source": {"session_title"}, "X-Session-Id": {"sess"}},
			want:    true,
		},
		{
			name:    "ZCode 主轮次不命中",
			headers: http.Header{"X-Zcode-Query-Source": {"main_turn"}, "X-Session-Id": {"sess"}},
			want:    false,
		},
		{
			name:    "空头不命中",
			headers: http.Header{},
			want:    false,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := isBackground(copyCandidateHeaders(c.headers)); got != c.want {
				t.Fatalf("isBackground = %v, want %v", got, c.want)
			}
		})
	}
}

// TestBackgroundDroppedBeforeWrite 验证命中规则的请求不写 blob、不写索引，
// 且计入 dropped。异步 worker 完成以 dropped 计数为准（flush 早退在写盘之前）。
func TestBackgroundDroppedBeforeWrite(t *testing.T) {
	counters := &captureCounters{}
	s, err := newSink(config{
		DashcamDir:      t.TempDir(),
		MaxRequest:      defaultMaxBytes,
		MaxResponse:     defaultMaxBytes,
		GzipOver:        defaultGzipOver,
		MemBudget:       defaultMemBudget,
		FlushWorkers:    1,
		QueueCap:        256,
		MaxConnsPerHost: defaultConnsHost,
		IdleTimeout:     defaultIdleBackup,
	}, counters)
	if err != nil {
		t.Fatalf("newSink: %v", err)
	}
	t.Cleanup(s.closeAndWait)

	// 先发一条正常请求，确认落盘链路本身可用。
	normal := s.begin(testCaptureRequest(t, "11111111aaaaaaaa11111111aaaaaaaa"), testFP)
	normal.writeRequest([]byte(`{"model":"m","prompt_cache_key":"keep-sess"}`))
	normal.finish("")
	if lines := waitIndexLines(t, s.cfg.DashcamDir, 1); len(lines) != 1 {
		t.Fatalf("正常请求应落一条索引，得到 %d 行", len(lines))
	}

	before := counters.dropped.Load()
	bgReq := testCaptureRequest(t, "22222222bbbbbbbb22222222bbbbbbbb")
	bgReq.Header.Set("X-Agent-Purpose", "conversation_topic")
	bg := s.begin(bgReq, testFP)
	bg.writeRequest([]byte(`{"model":"m"}`))
	bg.finish("")

	deadline := time.Now().Add(2 * time.Second)
	for counters.dropped.Load() <= before && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if counters.dropped.Load() != before+1 {
		t.Fatalf("后台请求应计入 dropped 一次，before=%d after=%d", before, counters.dropped.Load())
	}

	// 索引仍只有正常请求一行。
	if got := len(waitIndexLines(t, s.cfg.DashcamDir, 1)); got != 1 {
		t.Fatalf("后台请求不应写索引，期望 1 行，得到 %d", got)
	}
}

// TestBackgroundNoBlob 验证后台请求的 trace 在 blobs 目录无对应内容（段文件里
// 不存在该 trace 的记录无法直接查，改为断言段文件字节数未因后台请求增长）。
func TestBackgroundNoBlob(t *testing.T) {
	counters := &captureCounters{}
	s, err := newSink(config{
		DashcamDir:      t.TempDir(),
		MaxRequest:      defaultMaxBytes,
		MaxResponse:     defaultMaxBytes,
		GzipOver:        1 << 30, // 禁压缩，便于按字节断言
		MemBudget:       defaultMemBudget,
		FlushWorkers:    1,
		QueueCap:        256,
		MaxConnsPerHost: defaultConnsHost,
		IdleTimeout:     defaultIdleBackup,
	}, counters)
	if err != nil {
		t.Fatalf("newSink: %v", err)
	}
	t.Cleanup(s.closeAndWait)

	bgReq := testCaptureRequest(t, "33333333cccccccc33333333cccccccc")
	bgReq.Header.Set("X-Zcode-Query-Source", "session_title")
	bgOnly := s.begin(bgReq, testFP)
	bgOnly.writeRequest([]byte(`{"model":"m","messages":[{"content":"title-generation"}]}`))
	bgOnly.finish("")

	deadline := time.Now().Add(2 * time.Second)
	for counters.dropped.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	blobsDir := filepath.Join(s.cfg.DashcamDir, "blobs")
	entries, err := os.ReadDir(blobsDir)
	if err == nil && len(entries) > 0 {
		// 目录可能被 ensureDir 创建前就早退；此处只断言没有段文件。
		for _, e := range entries {
			if filepath.Ext(e.Name()) == ".pack" {
				t.Fatalf("后台请求不应产生段文件，发现 %s", e.Name())
			}
		}
	}
}
