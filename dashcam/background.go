package main

// 后台请求在采集端直接丢弃：命中规则的请求不写 blob、不写索引、计入 dropped。
// 规则表与 harnessProfiles 解耦——新增客户端不改此处，新增噪声不改 profile。
// 只收头字段规则：正文签名会随客户端提示词升级失效，且误伤面更大（设计裁决）。

// backgroundRule 是一条「不记录」规则：头名与期望值精确匹配。
type backgroundRule struct {
	name   string // 规则名，仅用于日志
	header string // 规范头名，经 candidateHeaders.get 取值
	value  string // 精确匹配值
}

// backgroundRules 当前两条规则均来自 2026-12-09 抓包实证：
//   - WorkBuddy 话题标题生成：X-Agent-Purpose = conversation_topic，且携带独立的
//     X-Conversation-ID，若不丢弃会凭空多出一条会话。
//   - ZCode 会话标题生成：X-Zcode-Query-Source = session_title，与父会话同 X-Session-Id，
//     按用户裁决同样不记录。
var backgroundRules = []backgroundRule{
	{name: "workbuddy-topic", header: "X-Agent-Purpose", value: "conversation_topic"},
	{name: "zcode-title", header: "X-Zcode-Query-Source", value: "session_title"},
}

// isBackground 判定候选头快照是否命中任一后台规则。只看 begin 拷贝的候选头，
// 不读正文、不依赖 harness 识别结果。
func isBackground(h candidateHeaders) bool {
	for _, rule := range backgroundRules {
		if h.get(rule.header) == rule.value {
			return true
		}
	}
	return false
}
