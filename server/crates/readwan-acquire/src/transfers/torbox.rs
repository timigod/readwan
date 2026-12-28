//! Only the cloud service sees a magnet. File downloads use a separate
//! HTTPS request with no Authorization header and no redirects.
use crate::{Error, Result, metadata::Secret, transport, verifier::Stage};
use reqwest::multipart::Form;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use std::path::PathBuf;
use url::Url;

pub struct Client {
    base: Url,
    token: Secret,
    http: reqwest::Client,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Transfer {
    pub id: u64,
    pub instant: bool,
}

#[derive(Deserialize)]
struct Reply<T> {
    success: bool,
    data: Option<T>,
}

#[derive(Debug, Deserialize)]
pub struct CloudFile {
    pub id: u64,
    pub name: String,
    pub size: u64,
}

async fn data<T: DeserializeOwned>(request: reqwest::RequestBuilder) -> Result<T> {
    let result: Reply<T> = transport::json(request).await?;
    if !result.success {
        return Err(Error::Failed);
    }
    result.data.ok_or(Error::Response)
}

impl Client {
    /// Base URL up to and including /v1/api.
    pub fn new(base: Url, token: Secret) -> Result<Self> {
        if base.scheme() != "https" {
            return Err(Error::Address);
        }
        transport::endpoint(&base, &[])?;
        let http = transport::builder()
            .https_only(true)
            .build()
            .map_err(|_| Error::Transport)?;
        Ok(Self { base, token, http })
    }
    fn endpoint(&self, method: &str) -> Result<Url> {
        transport::endpoint(&self.base, &["torrents", method])
    }

    fn hash(input: &str) -> Result<String> {
        let hash = if input.starts_with("magnet:") {
            let url = Url::parse(input).map_err(|_| Error::Address)?;
            url.query_pairs()
                .find_map(|(k, v)| {
                    if k == "xt" {
                        v.strip_prefix("urn:btih:").map(str::to_ascii_lowercase)
                    } else {
                        None
                    }
                })
                .ok_or(Error::Address)?
        } else {
            input.to_ascii_lowercase()
        };
        if hash.len() != 40 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::Address);
        }
        Ok(hash)
    }
    pub(crate) async fn cached(
        &self,
        inputs: &[&str],
    ) -> Result<std::collections::HashSet<String>> {
        let mut hits = std::collections::HashSet::new();
        for batch in inputs.chunks(50) {
            let hashes: Vec<_> = batch
                .iter()
                .filter_map(|input| Some((Self::hash(input).ok()?, *input)))
                .collect();
            if hashes.is_empty() {
                continue;
            }
            let query = hashes
                .iter()
                .map(|(hash, _)| hash.as_str())
                .collect::<Vec<_>>()
                .join(",");
            let cached: Value = data(
                self.http
                    .get(self.endpoint("checkcached")?)
                    .bearer_auth(self.token.expose())
                    .query(&[("hash", query.as_str()), ("format", "object")]),
            )
            .await?;
            for (hash, input) in hashes {
                if cached[hash].is_object() {
                    hits.insert(input.to_owned());
                }
            }
        }
        Ok(hits)
    }
    pub async fn submit(&self, input: &str) -> Result<Transfer> {
        let hash = Self::hash(input)?;
        let token = self.token.expose();
        let cached: Value = data(
            self.http
                .get(self.endpoint("checkcached")?)
                .bearer_auth(token)
                .query(&[("hash", hash.as_str()), ("format", "object")]),
        )
        .await?;
        let instant = cached
            .as_object()
            .ok_or(Error::Response)?
            .get(&hash)
            .is_some_and(Value::is_object);
        let magnet = if input.starts_with("magnet:") {
            input.into()
        } else {
            format!("magnet:?xt=urn:btih:{hash}")
        };
        let result: Value = data(
            self.http
                .post(self.endpoint("createtorrent")?)
                .bearer_auth(token)
                .multipart(Form::new().text("magnet", magnet).text("seed", "3")),
        )
        .await?;
        Ok(Transfer {
            id: result["torrent_id"].as_u64().ok_or(Error::Response)?,
            instant,
        })
    }

    pub async fn poll(&self, id: u64) -> Result<Option<Vec<CloudFile>>> {
        match self.poll_status(id).await? {
            super::Poll::Complete(v) => Ok(Some(v)),
            super::Poll::Failed(e) => Err(e),
            _ => Ok(None),
        }
    }
    pub async fn poll_status(&self, id: u64) -> Result<super::Poll<Vec<CloudFile>>> {
        let result: Value = data(
            self.http
                .get(self.endpoint("mylist")?)
                .bearer_auth(self.token.expose())
                .query(&[
                    ("id", id.to_string()),
                    ("bypass_cache", "true".into()),
                    ("files", "true".into()),
                ]),
        )
        .await?;
        let job = match result.as_array() {
            Some(items) => match items.iter().find(|j| j["id"] == id) {
                Some(j) => j,
                None => return Ok(super::Poll::Missing),
            },
            None if result["id"] == id => &result,
            _ => return Err(Error::Response),
        };
        if matches!(
            job["download_state"].as_str(),
            Some("error" | "failed" | "dead" | "deleted" | "cancelled")
        ) {
            return Ok(super::Poll::Failed(Error::Failed));
        }
        if job["download_finished"] != true || job["download_present"] != true {
            return Ok(super::Poll::Pending(super::ProgressSnapshot::cloud(job)));
        }
        let files = serde_json::from_value(job["files"].clone()).map_err(|_| Error::Response)?;
        Ok(super::Poll::Complete(files))
    }

    pub async fn download(&self, id: u64, file_id: u64, stage: &Stage) -> Result<PathBuf> {
        let link: String = data(self.http.get(self.endpoint("requestdl")?).query(&[
            ("token", self.token.expose()),
            ("torrent_id", &id.to_string()),
            ("file_id", &file_id.to_string()),
            ("redirect", "false"),
        ]))
        .await?;
        let url = Url::parse(&link).map_err(|_| Error::Address)?;
        if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
            return Err(Error::Address);
        }
        stage
            .stream(transport::send(self.http.get(url)).await?)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio_rustls::{
        TlsAcceptor,
        rustls::{self, pki_types::PrivatePkcs8KeyDer},
    };

    #[tokio::test]
    async fn cache_before_creation_then_https_only_without_forwarding_credentials() {
        const HASH: &str = "0123456789abcdef0123456789abcdef01234567";
        let key = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
        let cert = key.cert.der().clone();
        let tls = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![cert.clone()],
            PrivatePkcs8KeyDer::from(key.signing_key.serialize_der()).into(),
        )
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("https://{}", listener.local_addr().unwrap());
        let mut client = Client::new(base.parse().unwrap(), Secret::new("test-bearer")).unwrap();
        client.http = transport::builder()
            .https_only(true)
            .tls_certs_only([reqwest::Certificate::from_der(&cert).unwrap()])
            .build()
            .unwrap();
        let service = tokio::spawn(async move {
            let acceptor = TlsAcceptor::from(Arc::new(tls));
            for i in 0..9 {
                let (socket, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(acceptor.accept(socket).await.unwrap());
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert_ne!(stream.read_line(&mut headers).await.unwrap(), 0);
                }
                let lower = headers.to_lowercase();
                let len = lower
                    .lines()
                    .find_map(|s| s.strip_prefix("content-length: "))
                    .map(|s| s.parse().unwrap())
                    .unwrap_or(0);
                let mut input = vec![0; len];
                stream.read_exact(&mut input).await.unwrap();
                let path = headers.split_whitespace().nth(1).unwrap();
                assert_eq!(lower.contains("authorization: bearer test-bearer"), i < 4);
                let data = match i {
                    0 => {
                        assert!(path.starts_with("/torrents/checkcached?hash="));
                        json!({(HASH):{"hash":HASH}})
                    }
                    1 => {
                        assert_eq!(path, "/torrents/createtorrent");
                        assert!(
                            String::from_utf8(input)
                                .unwrap()
                                .contains(&format!("magnet:?xt=urn:btih:{HASH}"))
                        );
                        json!({"torrent_id":17})
                    }
                    2 | 3 => {
                        assert!(path.starts_with("/torrents/mylist?id=17"));
                        json!({"id":17,"download_finished":i==3,"download_present":true,"files":[{"id":4,"name":"A.cbz","size":4}]})
                    }
                    4 | 7 => {
                        assert!(path.starts_with("/torrents/requestdl?token="));
                        json!(format!("{base}/file"))
                    }
                    6 => json!("http://example.test/no"),
                    _ => {
                        assert_eq!(path, "/file");
                        assert!(!headers.contains("test-bearer"));
                        Value::Null
                    }
                };
                let body = if data.is_null() {
                    "book".into()
                } else {
                    json!({"success":true,"data":data}).to_string()
                };
                let length = body.len() + usize::from(i == 8);
                let response = format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {length}\r\n\r\n{body}"
                );
                stream.write_all(response.as_bytes()).await.unwrap();
                stream.shutdown().await.unwrap();
            }
        });
        assert_eq!(
            client.submit(HASH).await.unwrap(),
            Transfer {
                id: 17,
                instant: true
            }
        );
        assert!(client.poll(17).await.unwrap().is_none());
        let files = client.poll(17).await.unwrap().unwrap();
        assert_eq!(files[0].id, 4);
        let root = tempfile::tempdir().unwrap();
        let stage = Stage::new(root.path(), "cloud").unwrap();
        let path = client.download(17, 4, &stage).await.unwrap();
        assert!(path.ends_with("incoming/temporary/cloud/download"));
        assert_eq!(std::fs::read(path).unwrap(), b"book");
        let error = client.download(17, 4, &stage).await.unwrap_err();
        assert!(matches!(error, Error::Address));
        let broken = Stage::new(root.path(), "broken").unwrap();
        let error = client.download(17, 4, &broken).await.unwrap_err();
        assert!(!format!("{error} {error:?}").contains("test-bearer"));
        assert_eq!(std::fs::read_dir(broken.directory()).unwrap().count(), 0);
        service.await.unwrap();
    }
}
