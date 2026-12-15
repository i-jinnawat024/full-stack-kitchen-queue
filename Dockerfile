# One image: the Go server with the built web app inside it (WEB_DIR).
#
#   docker build -t line-food-order \
#     --build-arg VITE_LIFF_ID=1234567890-abcdefgh --build-arg VITE_SHOP_NAME="ร้านของเรา" .
#
# VITE_* values are baked into the web bundle at build time (they are public:
# every customer's browser downloads them), so they are build args, not runtime env.

FROM node:26-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
ARG VITE_LIFF_ID=
ARG VITE_SHOP_NAME=
ENV VITE_LIFF_ID=$VITE_LIFF_ID VITE_SHOP_NAME=$VITE_SHOP_NAME
RUN npm run build

FROM golang:1.27-alpine AS server
WORKDIR /src
COPY backend/go.mod backend/go.sum ./
RUN go mod download
COPY backend/ ./
# Static binary (no cgo), debug info stripped; migrations are embedded in it.
# Compiling the Anthropic SDK needs a lot of memory: this step was killed in a
# Docker VM with 1.9 GB, so give Docker Desktop 4 GB or more, or build in CI
# (.github/workflows/ci.yml does) and pull the image on the server.
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=server /out/server /server
COPY --from=web /web/dist /web
ENV WEB_DIR=/web HTTP_ADDR=:8080
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=4s --start-period=10s --retries=3 CMD ["/server", "healthcheck"]
ENTRYPOINT ["/server"]
