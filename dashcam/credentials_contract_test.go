package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type credentialContract struct {
	Description string `json:"description"`
	Cases       []struct {
		Key      string            `json:"key"`
		Prefixes map[string]string `json:"prefixes"`
	} `json:"cases"`
}

// TestCredentialFingerprintContract 与看板侧共用 testdata/credentials/contract.json，
// 确保两侧对同一 token 的各形态指纹逐字节一致。
func TestCredentialFingerprintContract(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("testdata", "credentials", "contract.json"))
	if err != nil {
		t.Fatalf("读取契约样例: %v", err)
	}
	var contract credentialContract
	if err := json.Unmarshal(data, &contract); err != nil {
		t.Fatalf("解析契约样例: %v", err)
	}
	if len(contract.Cases) == 0 {
		t.Fatal("契约样例为空")
	}
	for _, tc := range contract.Cases {
		for prefix, want := range tc.Prefixes {
			if got := tokenFingerprint(prefix + tc.Key); got != want {
				t.Errorf("key=%q prefix=%q: got %s, want %s", tc.Key, prefix, got, want)
			}
		}
	}
}
