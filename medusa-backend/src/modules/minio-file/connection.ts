/**
 * S3 API endpoint → hostitel, port a TLS pro minio klienta. Holý hostitel nebo
 * `https://` = 443 přes TLS (R2, MinIO na Railway); `http://host:port` = bez
 * TLS na daném portu (lokální R2 z `local/`, vlastní MinIO v počítači).
 */
export const connectionOf = (endPoint: string) => {
  const raw = endPoint.trim()
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
  const useSSL = url.protocol === "https:"
  const port = url.port ? Number(url.port) : useSSL ? 443 : 80
  const origin = `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}`
  return { host: url.hostname, port, useSSL, origin }
}
