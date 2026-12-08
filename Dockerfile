FROM denoland/deno:2.9.4@sha256:c777b4b225501a61074837e90a826a58f99124837824023cd60334b1e2374498
WORKDIR /app
COPY deno.json deno.lock server.ts page-http.ts page-store.ts page-store-schema.ts owner-api.ts owner-domains.ts owner-page-store.ts owner-passkeys.ts ./
COPY payment.js app.js builder-upload.js receiver.js receiver-bank.js page-expiry.js creator.js creator-qr.js owner-passkey.js page-ui.js ./
COPY index.html pay.html create.html compare.html redirect.js styles.css receiver.css support.html privacy.html ./
COPY assets ./assets
COPY vendor ./vendor
COPY interface-design ./interface-design
COPY opendesign ./opendesign
RUN deno cache --lock=deno.lock --frozen server.ts
ENV PORT=8080 QRBEK_DB_PATH=/data/pages.sqlite3
USER deno
CMD ["run", "--cached-only", "--lock=deno.lock", "--frozen", "--allow-net=0.0.0.0:8080", "--allow-read=/app,/data", "--allow-write=/data", "--allow-env=PORT,QRBEK_DB_PATH,PUBLIC_ORIGIN,QRBEK_MAX_RECORDS,QRBEK_CREATE_RATE_LIMIT,QRBEK_CREATE_RATE_WINDOW_MS", "server.ts"]
