//! Never retain transport errors, URLs or server-supplied messages in diagnostics.
use crate::{Error, Result};
use reqwest::{Client, RequestBuilder, Response};
use serde::de::DeserializeOwned;
use std::time::Duration;
use url::Url;

pub fn client() -> Result<Client> {
    builder().build().map_err(|_| Error::Transport)
}

pub fn builder() -> reqwest::ClientBuilder {
    Client::builder()
        .user_agent(crate::metadata::http::USER_AGENT)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
}

pub fn endpoint(base: &Url, path: &[&str]) -> Result<Url> {
    let mut url = base.clone();
    if !matches!(base.scheme(), "http" | "https")
        || base.query().is_some()
        || base.fragment().is_some()
        || !base.username().is_empty()
        || base.password().is_some()
    {
        return Err(Error::Address);
    }
    url.path_segments_mut()
        .map_err(|_| Error::Address)?
        .pop_if_empty()
        .extend(path);
    Ok(url)
}

pub async fn send(request: RequestBuilder) -> Result<Response> {
    let response = request.send().await.map_err(|_| Error::Transport)?;
    if !response.status().is_success() {
        return Err(Error::Status(response.status().as_u16()));
    }
    Ok(response)
}

pub async fn body(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Transport)? {
        if chunk.len() > limit - data.len() {
            return Err(Error::Oversize);
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

pub async fn json<T: DeserializeOwned>(request: RequestBuilder) -> Result<T> {
    decode(send(request.timeout(Duration::from_secs(60))).await?).await
}

pub async fn decode<T: DeserializeOwned>(response: Response) -> Result<T> {
    serde_json::from_slice(&body(response, 4 << 20).await?).map_err(|_| Error::Response)
}
