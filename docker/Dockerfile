FROM rust:1-slim-bookworm AS mt5d
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
RUN cargo build --release --locked -p mt5d

FROM debian:bookworm-slim

ARG HANGOVER_VERSION=11.16
ARG HANGOVER_SHA256=dd7373202a168b7200cc36627a25b588511f3783756c2661bf4c022be8380aa8

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xdotool xvfb \
 && mkdir /tmp/hangover \
 && cd /tmp/hangover \
 && curl -fsSL --retry 3 -o hangover.tar "https://github.com/AndreRH/hangover/releases/download/hangover-${HANGOVER_VERSION}/hangover_${HANGOVER_VERSION}_debian12_bookworm_arm64.tar" \
 && echo "${HANGOVER_SHA256}  hangover.tar" | sha256sum -c - \
 && tar -xf hangover.tar \
 && find . -name '*.deb' -exec apt-get install -y --no-install-recommends {} + \
 && rm -rf /tmp/hangover /var/lib/apt/lists/*

RUN useradd --create-home --uid 1000 mt5 \
 && install -d -o mt5 -g mt5 /data \
 && install -d -m 1777 /tmp/.X11-unix
COPY --from=mt5d /src/target/release/mt5d /usr/local/bin/mt5d
COPY mql5/*.mq5 /mql5/
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --chmod=755 docker/mt5-account /usr/local/bin/mt5-account

# HODLL64/HODLL select the x86_64 and i386 emulators used by Hangover.
ENV WINEPREFIX=/data/template/wine \
    WINEARCH=win64 \
    WINEDEBUG=-all \
    WINEDLLOVERRIDES=mscoree,mshtml= \
    HODLL64=libarm64ecfex.dll \
    HODLL=wowbox64.dll \
    DISPLAY=:0

USER mt5
VOLUME /data
ENTRYPOINT ["entrypoint.sh"]
