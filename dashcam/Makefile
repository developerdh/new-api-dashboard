# new-api-dashcam 构建入口（Linux / CI 使用；Windows 直接参考 README 的 go build 命令）
# 开发期制品按 R3 命名：<基础版本>-dev.<date +%g%V%u%H%M>；基础版本取最新 dashcam 发布 tag。
# 发布时显式传入 VERSION=<发布版本> 覆盖。
DASHCAM_BASE ?= $(shell git tag --list 'dashcam-v*' --sort=-v:refname | head -n1 | sed 's/^dashcam-v//' 2>/dev/null || echo 0.1.1)
DEV_SEQ ?= $(shell date +%g%V%u%H%M)
VERSION ?= $(DASHCAM_BASE)-dev.$(DEV_SEQ)
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: build linux image vet clean

build:
	CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o bin/new-api-dashcam .

linux:
	mkdir -p dist
	for arch in amd64 arm64; do \
		CGO_ENABLED=0 GOOS=linux GOARCH=$$arch go build -trimpath \
			-ldflags="$(LDFLAGS)" -o dist/new-api-dashcam-linux-$$arch . || exit 1; \
	done
	@ls -lh dist/

image:
	docker build --build-arg VERSION=$(VERSION) -t new-api-dashcam:$(VERSION) .

vet:
	go vet ./...
	@test -z "$$(gofmt -l .)" || { echo "存在未格式化文件"; gofmt -l .; exit 1; }

clean:
	rm -rf bin dist
