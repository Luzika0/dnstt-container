FROM golang:1.24-alpine AS build
ENV CGO_ENABLED=0 GOOS=linux
RUN apk add --no-cache ca-certificates
RUN go install www.bamsoftware.com/git/dnstt.git/dnstt-server@v1.20260501.0

WORKDIR /src
COPY container_src/go.mod ./go.mod
COPY container_src/main.go ./main.go
RUN go build -trimpath -ldflags="-s -w" -o /out/dnstt-container .

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /go/bin/dnstt-server /usr/local/bin/dnstt-server
COPY --from=build /out/dnstt-container /usr/local/bin/dnstt-container
USER 65532:65532
EXPOSE 5300/udp 8080/tcp
ENTRYPOINT ["/usr/local/bin/dnstt-container"]
