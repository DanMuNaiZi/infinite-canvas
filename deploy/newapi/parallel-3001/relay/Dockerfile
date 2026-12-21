FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go test -mod=readonly ./... && CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o /out/relay .

FROM scratch
COPY --from=build /out/relay /canvas-primary-relay
USER 65534:65534
EXPOSE 3000
ENTRYPOINT ["/canvas-primary-relay"]
