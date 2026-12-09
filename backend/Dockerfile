# Backend (Rust) pro Railway. Kořen služby = složka backend/.
# Sestavení: rust (Debian bookworm, OpenSSL pro native-tls) → malý běhový obraz.
FROM rust:1-bookworm AS build
WORKDIR /src
COPY . .
RUN cargo build --release --locked --bin backend-rs

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates libssl3 tzdata \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/target/release/backend-rs /app/backend-rs
ENV RUST_LOG=info TZ=Europe/Prague
# Prázdná databáze: migrate založí schéma (i moduly Aktivit); dál jen „Vše použité".
CMD ["sh", "-c", "/app/backend-rs migrate && exec /app/backend-rs serve"]
