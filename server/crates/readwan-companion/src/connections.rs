use crate::{
    Audience, Error, ProviderKind as Kind, Reader, Result, default_thinking_level,
    device_auth::{Access, Devices, Endpoints, Tokens},
    prompt::{Answer, Ask},
    providers::{CompanionProvider, Delta, HttpProvider, configured_url, model_info},
    rules::{ModelInfo, SpoilerScope, ThinkingControl, default_friends_model},
    store::{Store, now},
    stored_thinking_level, validate_thinking_level,
};
use futures_util::{StreamExt, stream::BoxStream};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Row, SqliteConnection};
use std::{path::Path, sync::Arc, time::Duration};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connect {
    #[serde(alias = "providerKind")]
    pub provider: Kind,
    pub base_url: Option<String>,
    #[serde(default, alias = "secretKey", alias = "apiKey")]
    pub key: String,
    pub model_id: Option<String>,
    #[serde(default, alias = "thinkingLevel", alias = "reasoningEffort")]
    pub thinking_depth: Option<String>,
}

#[derive(Default)]
pub struct Presets {
    pub personal: Option<Connect>,
    pub friends: Option<Connect>,
    pub endpoints: Endpoints,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    pub audience: Audience,
    pub model_id: String,
    #[serde(default, alias = "thinkingLevel", alias = "reasoningEffort")]
    pub thinking_depth: String,
    #[serde(default)]
    pub thinking_control: Option<ThinkingControl>,
}

pub struct Companion {
    pub(crate) store: Store,
    pub(crate) devices: Devices,
    presets: tokio::sync::Mutex<Option<Presets>>,
    catalog_unavailable: std::sync::atomic::AtomicBool,
}

#[derive(sqlx::FromRow)]
pub(crate) struct Connection {
    pub id: String,
    pub account_id: String,
    pub provider_kind: Kind,
    pub base_url: String,
    pub secret_ciphertext_or_blob: Vec<u8>,
    pub refresh_token_blob: Option<Vec<u8>>,
    pub token_expires_at: Option<i64>,
    pub model_id: String,
    pub thinking_depth: String,
    thinking_control: ThinkingControl,
    pub catalog_json: String,
    pub managed: bool,
}

impl Connection {
    fn catalog(&self) -> Result<Vec<ModelInfo>> {
        serde_json::from_str(&self.catalog_json).map_err(|_| Error::Storage)
    }

    fn model(&self) -> Result<ModelInfo> {
        let mut model = self
            .catalog()?
            .into_iter()
            .find(|m| m.id == self.model_id)
            .unwrap_or_else(|| {
                model_info(
                    &self.model_id,
                    self.provider_kind,
                    &self.base_url,
                    &Value::Null,
                )
            });
        // The selection can have a native level even when discovery supplies no controls.
        model.supports_thinking_depth |= !stored_thinking_level(&self.thinking_depth).is_empty();
        Ok(model)
    }

    fn same_selection(&self, other: &Self) -> bool {
        self.id == other.id
            && self.model_id == other.model_id
            && self.thinking_depth == other.thinking_depth
            && self.thinking_control == other.thinking_control
    }

    pub(crate) fn context(&self, field: &'static str) -> [&str; 4] {
        [&self.account_id, &self.id, &self.base_url, field]
    }
}

pub(crate) fn default_base(provider: Kind) -> Result<&'static str> {
    Ok(match provider {
        Kind::Local => "http://127.0.0.1:11434",
        Kind::ResponsesApi => "https://api.openai.com/v1",
        Kind::MessagesApi => "https://api.anthropic.com/v1",
        Kind::GeminiApi => "https://generativelanguage.googleapis.com/v1beta",
        _ => return Err(Error::Invalid),
    })
}

async fn discover(
    kind: Kind,
    base: &str,
    access: Access,
    operator: bool,
    selected: &str,
) -> Result<Vec<ModelInfo>> {
    tokio::time::timeout(Duration::from_secs(3), async {
        HttpProvider::with_access(kind, base, access, operator)
            .await?
            .catalog(Some(selected))
            .await
    })
    .await
    .map_err(|_| Error::Provider)?
}

fn base(config: &Connect, managed: bool) -> Result<&str> {
    let default = default_base(config.provider)?;
    let hub = managed
        && config.provider == Kind::ResponsesApi
        && config
            .base_url
            .as_deref()
            .is_some_and(|url| !url.trim().is_empty());
    if config.provider != Kind::Local && !hub && config.key.trim().is_empty() {
        return Err(Error::Invalid);
    }
    Ok(config
        .base_url
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(default))
}

fn model_id(value: &str) -> Result<&str> {
    if value.trim().is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
        return Err(Error::Invalid);
    }
    Ok(value.trim())
}

pub(crate) struct Selection<'a> {
    pub kind: Kind,
    pub base: &'a str,
    pub tokens: Tokens,
    pub models: &'a [ModelInfo],
    pub chosen: &'a ModelInfo,
    pub depth: &'a str,
    pub automatic_depth: bool,
    pub control: ThinkingControl,
    pub audience: Audience,
    pub preset: Option<(&'a str, bool)>,
}

impl Companion {
    pub async fn open(dir: &Path, mut presets: Presets) -> Result<Arc<Self>> {
        for config in [&presets.personal, &presets.friends].into_iter().flatten() {
            let url = base(config, true)?;
            configured_url(url, config.provider)?;
            if config.provider == Kind::ResponsesApi && config.key.trim().is_empty() {
                // Reject public keyless hubs at startup and check DNS again for every question.
                HttpProvider::new(config.provider, url, String::new(), true).await?;
            }
            model_id(config.model_id.as_deref().ok_or(Error::Invalid)?)?;
        }
        let store = Store::open(dir).await?;
        let devices = Devices::new(std::mem::take(&mut presets.endpoints))?;
        let companion = Arc::new(Self {
            store,
            devices,
            presets: tokio::sync::Mutex::new(Some(presets)),
            catalog_unavailable: Default::default(),
        });
        companion.initialize().await?;
        Ok(companion)
    }

    // On a fresh friends instance the owner may not exist until the first invitation
    // is redeemed. Never transfer operator credentials to a subsequent owner.
    pub async fn initialize(&self) -> Result<()> {
        let mut pending = self.presets.lock().await;
        let Some(presets) = pending.as_ref() else {
            return Ok(());
        };
        let mut tx = self.store.db.begin().await?;
        let owner:Option<(String,bool)>=sqlx::query_as("SELECT id,revoked_at IS NULL FROM accounts WHERE role='owner' ORDER BY created_at,id LIMIT 1")
            .fetch_optional(&mut *tx).await?;
        let Some((id, true)) = owner else {
            return Ok(());
        };
        tx.commit().await?;
        // Network discovery must never hold the database write lock.
        let mut seeds = Vec::new();
        for (audience, config) in [
            (Audience::Personal, &presets.personal),
            (Audience::Friends, &presets.friends),
        ] {
            if let Some(config) = config {
                let url = configured_url(base(config, true)?, config.provider)?;
                let name = model_id(config.model_id.as_deref().ok_or(Error::Invalid)?)?;
                let configured_depth = config
                    .thinking_depth
                    .as_deref()
                    .map(validate_thinking_level)
                    .transpose()?;
                let mut base = url.as_str().trim_end_matches('/').to_owned();
                if config.provider == Kind::Local && url.path() == "/" {
                    base.push_str("/api")
                }
                let models = discover(
                    config.provider,
                    &base,
                    Access::Key(config.key.clone()),
                    true,
                    name,
                )
                .await;
                if models.is_err() {
                    self.catalog_unavailable
                        .store(true, std::sync::atomic::Ordering::Relaxed)
                }
                seeds.push((
                    audience,
                    Some((config, base, name, configured_depth, models)),
                ));
            } else {
                seeds.push((audience, None));
            }
        }
        let mut tx = self.store.db.begin_with("BEGIN IMMEDIATE").await?;
        let active: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM accounts WHERE id=? AND role='owner' AND revoked_at IS NULL)")
            .bind(&id).fetch_one(&mut *tx).await?;
        if !active {
            return Ok(());
        }
        for (audience, seed) in seeds {
            if let Some((config, base, name, configured_depth, models)) = seed {
                let models = match models {
                    Ok(models) => models,
                    Err(_) => {
                        let old:Option<String>=sqlx::query_scalar("SELECT catalog_json FROM companion_connections WHERE account_id=? AND audience=? AND base_url=? AND provider_kind=? AND managed=1")
                            .bind(&id).bind(audience).bind(&base).bind(config.provider).fetch_optional(&mut *tx).await?;
                        old.and_then(|s| serde_json::from_str(&s).ok())
                            .unwrap_or_default()
                    }
                };
                // Refresh credentials and capabilities on restart. Only the same operator
                // preset may carry forward a model and level chosen in Account.
                let preset = json!([name, configured_depth]).to_string();
                let saved: Option<(String, String, ThinkingControl)> = sqlx::query_as(
                    "SELECT model_id,thinking_depth,thinking_control FROM companion_connections
                     WHERE account_id=? AND audience=? AND provider_kind=? AND base_url=?
                     AND managed=1 AND preset_json=? AND model_chosen=1",
                )
                .bind(&id)
                .bind(audience)
                .bind(config.provider)
                .bind(&base)
                .bind(&preset)
                .fetch_optional(&mut *tx)
                .await?;
                let overridden = saved.is_some();
                let (name, configured_depth) = match &saved {
                    Some((model, depth, _)) => (model.as_str(), Some(stored_thinking_level(depth))),
                    None => (name, configured_depth),
                };
                let automatic_depth = configured_depth.is_none();
                let fallback = model_info(name, config.provider, &base, &Value::Null);
                let chosen = models.iter().find(|m| m.id == name).unwrap_or(&fallback);
                let depth = match configured_depth {
                    Some(raw) => raw,
                    None => default_thinking_level(chosen, audience == Audience::Friends),
                };
                self.save(
                    &mut tx,
                    &id,
                    Selection {
                        kind: config.provider,
                        base: &base,
                        tokens: Tokens::key(&config.key),
                        models: &models,
                        chosen,
                        depth: &depth,
                        automatic_depth,
                        control: saved.as_ref().map_or_else(
                            || chosen.thinking_control.selection(&depth),
                            |(_, _, control)| *control,
                        ),
                        audience,
                        preset: Some((&preset, overridden)),
                    },
                )
                .await?;
            } else {
                sqlx::query("DELETE FROM companion_connections WHERE managed=1 AND account_id=? AND audience=?")
                    .bind(&id).bind(audience).execute(&mut *tx).await?;
            }
        }
        tx.commit().await?;
        *pending = None;
        Ok(())
    }

    pub(crate) async fn save(
        &self,
        db: &mut SqliteConnection,
        account: &str,
        selection: Selection<'_>,
    ) -> Result<()> {
        let Selection {
            kind,
            base,
            tokens,
            models,
            chosen,
            depth,
            automatic_depth,
            control,
            audience,
            preset,
        } = selection;
        let managed = preset.is_some();
        if kind.device() && (audience != Audience::Personal || managed) {
            return Err(Error::Forbidden);
        }
        let id = Uuid::new_v4().to_string();
        let key = self
            .store
            .seal(&[account, &id, base, "key"], &tokens.access)?;
        let refresh = tokens
            .refresh
            .as_deref()
            .map(|r| self.store.seal(&[account, &id, base, "refresh"], r))
            .transpose()?;
        sqlx::query("INSERT INTO companion_connections
          (id,account_id,audience,provider_kind,base_url,secret_ciphertext_or_blob,refresh_token_blob,
           token_expires_at,model_id,thinking_depth,supports_vision,supports_thinking_depth,catalog_json,
           managed,updated_at,preset_json,model_chosen,automatic_depth,thinking_control) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(account_id,audience) DO UPDATE SET id=excluded.id,provider_kind=excluded.provider_kind,base_url=excluded.base_url,
          secret_ciphertext_or_blob=excluded.secret_ciphertext_or_blob,refresh_token_blob=excluded.refresh_token_blob,
          token_expires_at=excluded.token_expires_at,model_id=excluded.model_id,thinking_depth=excluded.thinking_depth,
          supports_vision=excluded.supports_vision,supports_thinking_depth=excluded.supports_thinking_depth,
          catalog_json=excluded.catalog_json,managed=excluded.managed,updated_at=excluded.updated_at,
          preset_json=excluded.preset_json,model_chosen=excluded.model_chosen,automatic_depth=excluded.automatic_depth,thinking_control=excluded.thinking_control")
            .bind(&id).bind(account).bind(audience).bind(kind).bind(base).bind(key).bind(refresh).bind(tokens.expires)
            .bind(&chosen.id).bind(depth).bind(chosen.supports_vision).bind(chosen.supports_thinking_depth || !depth.is_empty())
            .bind(json!(models).to_string()).bind(managed).bind(now())
            .bind(preset.map(|(key, _)| key)).bind(preset.is_some_and(|(_, chosen)| chosen)).bind(automatic_depth).bind(control)
            .execute(&mut *db).await?;
        let friends = audience == Audience::Friends;
        let default = if friends {
            Some(chosen.id.as_str())
        } else {
            default_friends_model(models, &chosen.id)
        };
        let friends_model = default
            .and_then(|id| models.iter().find(|m| m.id == id))
            .unwrap_or(chosen);
        let friends_depth = if friends {
            depth.to_owned()
        } else {
            default_thinking_level(friends_model, true)
        };
        let friends_control = if friends {
            control
        } else {
            friends_model.thinking_control.selection(&friends_depth)
        };
        sqlx::query("INSERT INTO companion_owner_settings(owner_account_id,friends_model_id,friends_thinking_depth,friends_automatic_depth,friends_thinking_control,updated_at)
            SELECT id,?,?,?,?,? FROM accounts WHERE id=? AND role='owner' AND revoked_at IS NULL
            ON CONFLICT(owner_account_id) DO UPDATE SET friends_model_id=excluded.friends_model_id,
            friends_thinking_depth=excluded.friends_thinking_depth,friends_automatic_depth=excluded.friends_automatic_depth,friends_thinking_control=excluded.friends_thinking_control,updated_at=excluded.updated_at
            WHERE ? OR companion_owner_settings.friends_model_id IS NULL")
            .bind(default).bind(&friends_depth).bind(!friends || automatic_depth).bind(friends_control).bind(now()).bind(account).bind(friends).execute(db).await?;
        Ok(())
    }

    pub async fn connect(&self, reader: &Reader, config: Connect) -> Result<Value> {
        let mut provider = HttpProvider::new(
            config.provider,
            base(&config, false)?,
            config.key.clone(),
            false,
        )
        .await?;
        let (models, unavailable) =
            match provider.discover_selected(config.model_id.as_deref()).await {
                Ok(models) => (models, false),
                Err(_) if config.model_id.is_some() => (Vec::new(), true),
                Err(error) => return Err(error),
            };
        let selected = model_id(
            config
                .model_id
                .as_deref()
                .or_else(|| models.first().map(|m| m.id.as_str()))
                .ok_or(Error::Provider)?,
        )?
        .to_owned();
        // A typed name is not part of the provider's ranking. Preserve the original
        // catalog for the shared default, even when the reader types an unlisted model.
        let explicit = config
            .thinking_depth
            .as_deref()
            .map(validate_thinking_level)
            .transpose()?;
        let automatic_depth = explicit.is_none();
        let custom = model_info(&selected, config.provider, &provider.base, &Value::Null);
        let chosen = models.iter().find(|m| m.id == selected).unwrap_or(&custom);
        let depth = explicit.unwrap_or_else(|| default_thinking_level(chosen, false));
        provider.check(chosen, &depth).await?;
        let _guard = self.devices.lock(&reader.id).await;
        self.devices.cancel(&reader.id).await;
        let mut tx = self.store.begin(reader, true).await?;
        self.save(
            &mut tx,
            &reader.id,
            Selection {
                kind: config.provider,
                base: &provider.base,
                tokens: Tokens::key(&config.key),
                models: &models,
                chosen,
                depth: &depth,
                automatic_depth,
                control: chosen.thinking_control.selection(&depth),
                audience: Audience::Personal,
                preset: None,
            },
        )
        .await?;
        tx.commit().await?;
        let mut status = self.status(reader).await?;
        if unavailable {
            status["catalogUnavailable"] = json!(true)
        }
        Ok(status)
    }

    pub async fn disconnect(&self, reader: &Reader) -> Result<()> {
        let _guard = self.devices.lock(&reader.id).await;
        self.devices.cancel(&reader.id).await;
        let mut tx = self.store.begin(reader, true).await?;
        sqlx::query("DELETE FROM companion_connections WHERE account_id=? AND audience='personal'")
            .bind(&reader.id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn choose(self: &Arc<Self>, reader: &Reader, choice: ModelChoice) -> Result<()> {
        let model = model_id(&choice.model_id)?;
        let mut tx = self.store.begin(reader, false).await?;
        let connection = for_choice(&mut tx, reader, choice.audience).await?;
        tx.commit().await?;
        let mut discovered = Vec::new();
        if let Some(c) = &connection
            && !c.catalog()?.iter().any(|m| m.id == model)
        {
            let access = self.access_token(reader, c).await?;
            discovered = discover(
                c.provider_kind,
                &c.base_url,
                access,
                c.managed || c.provider_kind.device(),
                model,
            )
            .await?;
        }

        let mut tx = self.store.begin(reader, true).await?;
        let mut current = for_choice(&mut tx, reader, choice.audience).await?;
        if current.as_ref().map(|c| &c.id) != connection.as_ref().map(|c| &c.id) {
            return Err(Error::Disconnected);
        }
        if let Some(c) = &mut current
            && !discovered.is_empty()
        {
            // Keep previously listed aliases when the service returns a partial catalog.
            for old in c.catalog()? {
                if !discovered.iter().any(|m| m.id == old.id) {
                    discovered.push(old);
                }
            }
            c.catalog_json = json!(discovered).to_string();
            sqlx::query("UPDATE companion_connections SET catalog_json=? WHERE id=?")
                .bind(&c.catalog_json)
                .bind(&c.id)
                .execute(&mut *tx)
                .await?;
        }
        let chosen_depth = validate_thinking_level(&choice.thinking_depth)?;
        let info = if let Some(c) = &mut current {
            c.model_id = model.into();
            c.thinking_depth.clone_from(&chosen_depth);
            Some(c.model()?)
        } else {
            None
        };
        let discovered_control = info
            .as_ref()
            .map_or(ThinkingControl::None, |m| m.thinking_control);
        let control = match choice.thinking_control {
            // A typed level can have the same spelling as a switch label.
            Some(ThinkingControl::Levels) if !chosen_depth.is_empty() => ThinkingControl::Levels,
            Some(ThinkingControl::Boolean)
                if discovered_control != ThinkingControl::Boolean
                    || !matches!(chosen_depth.as_str(), "off" | "on" | "") =>
            {
                return Err(Error::Invalid);
            }
            _ => discovered_control.selection(&chosen_depth),
        };
        if choice.audience == Audience::Friends {
            sqlx::query("INSERT INTO companion_owner_settings(owner_account_id,friends_model_id,friends_thinking_depth,friends_thinking_control,updated_at)
                VALUES(?,?,?,?,?) ON CONFLICT(owner_account_id) DO UPDATE SET friends_model_id=excluded.friends_model_id,
                friends_thinking_depth=excluded.friends_thinking_depth,friends_thinking_control=excluded.friends_thinking_control,friends_automatic_depth=0,updated_at=excluded.updated_at")
                    .bind(&reader.id).bind(model).bind(&chosen_depth).bind(control).bind(now()).execute(&mut *tx).await?;
        } else if current.is_none() {
            return Err(Error::Disconnected);
        }
        // A shared choice on a personal connection belongs only in owner settings.
        if let (Some(c), Some(info)) = (current, info)
            && (choice.audience == Audience::Personal || c.managed)
        {
            sqlx::query("UPDATE companion_connections SET model_id=?,thinking_depth=?,thinking_control=?,supports_vision=?,supports_thinking_depth=?,updated_at=?,model_chosen=1,automatic_depth=0 WHERE id=?")
                .bind(model).bind(&chosen_depth).bind(control).bind(info.supports_vision).bind(info.supports_thinking_depth).bind(now()).bind(&c.id).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn status(&self, reader: &Reader) -> Result<Value> {
        let mut tx = self.store.begin(reader, false).await?;
        let personal = personal(&mut tx, &reader.id).await?;
        let shared = shared(&mut tx, &reader.id).await?;
        let own = personal.as_ref().map(Connection::model).transpose()?;
        let friend = shared.as_ref().map(Connection::model).transpose()?;
        let search = personal.as_ref().or(shared.as_ref()).is_some_and(|c| {
            crate::providers::search_available(c.provider_kind, &c.base_url, &c.model_id)
        });
        let mut status = json!({"webSearchAvailable":search,"canAsk":personal.is_some()||shared.is_some(),
            "source":if personal.is_some(){"personal"}else if shared.is_some(){"shared"}else{"none"},
            "supportsVision":own.as_ref().or(friend.as_ref()).is_some_and(|m|m.supports_vision),
            "personal":{"connected":false,"managed":false,"hasKey":false},"sharedByOwner":{"enabled":false}});
        if let (Some(c), Some(m)) = (personal, own) {
            status["models"] = json!(c.catalog()?);
            if c.managed
                && self
                    .catalog_unavailable
                    .load(std::sync::atomic::Ordering::Relaxed)
            {
                status["catalogUnavailable"] = json!(true);
            }
            let has_key = !c.provider_kind.device()
                && c.provider_kind != Kind::Local
                && !self
                    .store
                    .unseal(&c.context("key"), &c.secret_ciphertext_or_blob)?
                    .trim()
                    .is_empty();
            let depth = stored_thinking_level(&c.thinking_depth);
            status["personal"] = json!({"connected":true,"managed":c.managed,"hasKey":has_key,"provider":c.provider_kind,"modelId":m.id,
                "thinkingDepth":depth,"thinkingControl":c.thinking_control,"supportsVision":m.supports_vision,"supportsThinkingDepth":m.supports_thinking_depth});
        }
        if let Some(m) = friend {
            status["sharedByOwner"] = json!({"enabled":true,"supportsVision":m.supports_vision,
            "retainsHistoryNote":"The service may keep questions and answers. Its account holder may see them."});
        }
        if reader.owner {
            let settings:Option<(Option<String>,String,bool)>=sqlx::query_as("SELECT friends_model_id,friends_thinking_depth,share_with_new_friends FROM companion_owner_settings WHERE owner_account_id=?")
                .bind(&reader.id).fetch_optional(&mut *tx).await?;
            let (model, raw_depth, auto) = settings.unwrap_or((None, String::new(), false));
            let count:i64=sqlx::query_scalar("SELECT count(*) FROM companion_friend_grants g
                JOIN accounts a ON a.id=g.friend_account_id
                WHERE g.owner_account_id=? AND g.enabled=1 AND a.role!='owner' AND a.revoked_at IS NULL")
                .bind(&reader.id).fetch_one(&mut *tx).await?;
            let connection = sharing_connection(&mut tx, &reader.id).await?;
            let catalog = connection
                .as_ref()
                .map(Connection::catalog)
                .transpose()?
                .unwrap_or_default();
            let selected = connection
                .as_ref()
                .filter(|_| model.is_some())
                .map(|c| c.model())
                .transpose()?;
            let depth = stored_thinking_level(&raw_depth);
            status["ownerSharing"] = json!({"managed":connection.as_ref().is_some_and(|c| c.managed),
                "friendsThinkingControl":connection.as_ref().map(|c| c.thinking_control),
                "friendsModelId":model,"friendsThinkingDepth":depth,
                "friendsSupportsVision":selected.as_ref().is_some_and(|m| m.supports_vision),
                "friendsSupportsThinkingDepth":selected.as_ref().is_some_and(|m| m.supports_thinking_depth),
                "friendsModels":catalog, "shareWithNewFriends":auto,"sharedFriendCount":count});
        }
        Ok(status)
    }

    pub async fn friends(&self, reader: &Reader) -> Result<Value> {
        if !reader.owner {
            return Err(Error::Forbidden);
        }
        let mut tx = self.store.begin(reader, false).await?;
        let rows=sqlx::query("SELECT a.id,a.display_name,coalesce(g.enabled,0) AS enabled,coalesce(sum(u.question_count),0) AS questions
            FROM accounts a LEFT JOIN companion_friend_grants g ON g.friend_account_id=a.id AND g.owner_account_id=?
            LEFT JOIN companion_usage_counters u ON u.account_id=a.id
            WHERE a.role!='owner' AND a.revoked_at IS NULL GROUP BY a.id ORDER BY a.display_name,a.id")
            .bind(&reader.id).fetch_all(&mut *tx).await?;
        let friends:Vec<_>=rows.into_iter().map(|row|json!({"accountId":row.get::<String,_>("id"),
            "displayName":row.get::<String,_>("display_name"),"enabled":row.get::<bool,_>("enabled"),
            "questionCount":row.get::<i64,_>("questions")})).collect();
        Ok(json!({"friends":friends}))
    }

    pub async fn sharing(
        &self,
        reader: &Reader,
        friend: Option<&str>,
        enabled: bool,
    ) -> Result<()> {
        if !reader.owner {
            return Err(Error::Forbidden);
        }
        let mut tx = self.store.begin(reader, true).await?;
        if let Some(id) = friend {
            let result=sqlx::query("INSERT INTO companion_friend_grants SELECT ?,id,?,? FROM accounts WHERE id=? AND role!='owner' AND revoked_at IS NULL
                ON CONFLICT(owner_account_id,friend_account_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at")
                .bind(&reader.id).bind(enabled).bind(now()).bind(id).execute(&mut *tx).await?;
            if result.rows_affected() == 0 {
                return Err(Error::Invalid);
            }
        } else {
            sqlx::query("INSERT INTO companion_owner_settings(owner_account_id,share_with_new_friends,updated_at) VALUES(?,?,?)
              ON CONFLICT(owner_account_id) DO UPDATE SET share_with_new_friends=excluded.share_with_new_friends,updated_at=excluded.updated_at")
                .bind(&reader.id).bind(enabled).bind(now()).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn start_answer(
        self: &Arc<Self>,
        reader: &Reader,
        prompt: &crate::prompt::Prompt,
        previous: Option<&Connection>,
    ) -> Result<(crate::providers::Deltas, Connection)> {
        let mut tx = self.store.begin(reader, false).await?;
        let (c, shared_use) = match personal(&mut tx, &reader.id).await? {
            Some(c) => (c, false),
            None => (
                shared(&mut tx, &reader.id)
                    .await?
                    .ok_or(Error::Disconnected)?,
                true,
            ),
        };
        tx.commit().await?;
        if previous.is_some_and(|old| !old.same_selection(&c)) {
            return Err(Error::Disconnected);
        }
        let model = c.model()?;
        if prompt.image.is_some() && !model.supports_vision {
            return Err(Error::Vision);
        }
        let key = self.access_token(reader, &c).await?;
        let provider = HttpProvider::with_access(
            c.provider_kind,
            &c.base_url,
            key,
            c.managed || c.provider_kind.device(),
        )
        .await?;
        // Check the grant again after network lookup or refresh. Never charge a personal question
        // to the shared connection or include it in the owner's counts.
        let mut tx = self.store.begin(reader, shared_use).await?;
        let current = match personal(&mut tx, &reader.id).await? {
            None if shared_use => shared(&mut tx, &reader.id).await?,
            own => own,
        };
        if !current.is_some_and(|row| row.same_selection(&c)) {
            return Err(Error::Disconnected);
        }
        if shared_use && previous.is_none() {
            sqlx::query("INSERT INTO companion_usage_counters VALUES(?,date('now'),1) ON CONFLICT(account_id,day_utc) DO UPDATE SET question_count=question_count+1")
                .bind(&reader.id).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        let depth = stored_thinking_level(&c.thinking_depth);
        Ok((
            provider
                .stream(&model, &depth, c.thinking_control, Some(prompt))
                .await?,
            c,
        ))
    }

    pub fn ask(self: Arc<Self>, reader: Reader, mut ask: Ask) -> Result<BoxStream<'static, Value>> {
        let mut prompt = ask.build()?;
        Ok(Box::pin(async_stream::stream! {
            let mut previous = None;
            loop {
                let allowed = prompt.scope == SpoilerScope::SpoilersAllowed;
                yield json!({"type":"scope","scope":prompt.scope,"reason":if allowed{"reader_opt_in"}else{"reader_limit"}});
                let (mut stream, connection) = match self.start_answer(&reader, &prompt, previous.as_ref()).await {
                    Ok(s) => s,
                    Err(e) => { yield error_event(e); return }
                };
                // nextScope arrives after the prose. Hold the provisional answer only
                // while a complete, validated note could require another request.
                let provisional = ask.can_expand();
                let mut answer = Answer::default();
                let mut reason = String::from("interrupted");
                while let Some(chunk) = stream.next().await {
                    let (s, local) = match chunk {
                        Ok(Delta::Text(s)) => (s, false),
                        Ok(Delta::Local(s)) => (s, true),
                        Ok(Delta::Finish(stop)) => { reason = stop; break }
                        Ok(Delta::Failure(code,message)) => { yield json!({"type":"error","code":code,"message":message}); return }
                        Err(_) => break,
                    };
                    match answer.push(&s, local) {
                        Ok(Some(text)) if !provisional => yield json!({"type":"delta","text":text}),
                        Ok(_) => (),
                        Err(_) => break,
                    }
                }
                let done = match answer.finish(&prompt, &reason) {
                    Ok(done) => done,
                    Err(e) => { yield error_event(e); return }
                };
                if provisional && done["pastLimit"] == true {
                    ask.expand();
                    prompt = match ask.build() {
                        Ok(full) => full,
                        Err(e) => { yield error_event(e); return }
                    };
                    previous = Some(connection);
                    continue;
                }
                if provisional {
                    yield json!({"type":"delta","text":done["answer"]});
                }
                yield done;
                return;
            }
        }))
    }
}

fn error_event(e: Error) -> Value {
    let code = match e {
        Error::Disconnected => "not_connected",
        Error::Vision => "vision_unavailable",
        Error::Forbidden => "forbidden",
        Error::SignIn => "sign_in",
        _ => "provider_error",
    };
    json!({"type":"error","code":code,"message":e.to_string()})
}

async fn personal(db: &mut SqliteConnection, account: &str) -> Result<Option<Connection>> {
    Ok(sqlx::query_as(
        "SELECT * FROM companion_connections WHERE account_id=? AND audience='personal'",
    )
    .bind(account)
    .fetch_optional(db)
    .await?)
}

async fn for_choice(
    db: &mut SqliteConnection,
    reader: &Reader,
    audience: Audience,
) -> Result<Option<Connection>> {
    match audience {
        Audience::Personal => personal(db, &reader.id).await,
        Audience::Friends if reader.owner => sharing_connection(db, &reader.id).await,
        Audience::Friends => Err(Error::Forbidden),
    }
}

// The owner's preview and every granted reader use the same connection and settings.
// Device plans and operator-only personal hubs never become shared credentials.
async fn sharing_connection(db: &mut SqliteConnection, owner: &str) -> Result<Option<Connection>> {
    let connection: Option<Connection> = sqlx::query_as("SELECT c.id,c.account_id,c.provider_kind,c.base_url,c.secret_ciphertext_or_blob,
        c.refresh_token_blob,c.token_expires_at,c.catalog_json,c.managed,
        coalesce(s.friends_model_id,c.model_id) AS model_id,
        coalesce(s.friends_thinking_depth,c.thinking_depth) AS thinking_depth,
        coalesce(s.friends_thinking_control,c.thinking_control) AS thinking_control
        FROM companion_connections c LEFT JOIN companion_owner_settings s ON s.owner_account_id=c.account_id
        WHERE c.account_id=?
        AND (c.audience='friends' OR c.managed=0)
        ORDER BY c.audience='friends' DESC LIMIT 1")
        .bind(owner).fetch_optional(db).await?;
    Ok(connection.filter(|c| !c.provider_kind.device()))
}

async fn shared(db: &mut SqliteConnection, account: &str) -> Result<Option<Connection>> {
    let owner: Option<String> = sqlx::query_scalar(
        "SELECT owner.id
        FROM companion_friend_grants g JOIN accounts owner ON owner.id=g.owner_account_id
        JOIN accounts friend ON friend.id=g.friend_account_id
        JOIN companion_owner_settings s ON s.owner_account_id=owner.id
        WHERE friend.id=? AND friend.role!='owner' AND friend.revoked_at IS NULL AND g.enabled=1
        AND owner.role='owner' AND owner.revoked_at IS NULL AND s.friends_model_id IS NOT NULL
        ORDER BY owner.created_at,owner.id LIMIT 1",
    )
    .bind(account)
    .fetch_optional(&mut *db)
    .await?;
    match owner {
        Some(id) => sharing_connection(db, &id).await,
        None => Ok(None),
    }
}

// Before typed controls, catalogs marked native lists separately from generated
// suggestions. Preserve explicit strings and only recover switches on the local API.
async fn upgrade_controls(db: &mut SqliteConnection) -> Result<()> {
    let typed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('companion_connections') WHERE name='thinking_control')",
    ).fetch_one(&mut *db).await?;
    if typed {
        return Ok(());
    }
    sqlx::raw_sql(
        "ALTER TABLE companion_connections ADD COLUMN thinking_control TEXT NOT NULL DEFAULT 'none';
         ALTER TABLE companion_owner_settings ADD COLUMN friends_thinking_control TEXT NOT NULL DEFAULT 'none';",
    ).execute(&mut *db).await?;
    let rows = sqlx::query("SELECT * FROM companion_connections")
        .fetch_all(&mut *db)
        .await?;
    for row in rows {
        let c = <Connection as sqlx::FromRow<_>>::from_row(&row)?;
        let mut models = c.catalog()?;
        for model in &mut models {
            model.thinking_control = if model.advertised_thinking_levels {
                ThinkingControl::Levels
            } else if c.provider_kind == Kind::Local
                && c.base_url.ends_with("/api")
                && model.thinking_levels == ["off", "on"]
            {
                ThinkingControl::Boolean
            } else {
                model.thinking_levels.clear();
                model.default_thinking_level = None;
                model.supports_thinking_depth = false;
                ThinkingControl::None
            };
        }
        let advertised = models
            .iter()
            .find(|m| m.id == c.model_id)
            .map_or(ThinkingControl::None, |m| m.thinking_control);
        let depth = if row.get::<bool, _>("automatic_depth") && advertised == ThinkingControl::None
        {
            ""
        } else {
            &c.thinking_depth
        };
        sqlx::query("UPDATE companion_connections SET catalog_json=?,thinking_depth=?,thinking_control=?,supports_thinking_depth=? WHERE id=?")
            .bind(json!(models).to_string()).bind(depth).bind(advertised.selection(depth))
            .bind(advertised != ThinkingControl::None || !depth.is_empty()).bind(c.id).execute(&mut *db).await?;
    }
    let owners: Vec<(String,bool)> = sqlx::query_as(
        "SELECT owner_account_id,friends_automatic_depth FROM companion_owner_settings WHERE friends_model_id IS NOT NULL"
    ).fetch_all(&mut *db).await?;
    for (owner, automatic) in owners {
        if let Some(c) = sharing_connection(db, &owner).await? {
            let advertised = c.model()?.thinking_control;
            let depth = if automatic && advertised == ThinkingControl::None {
                ""
            } else {
                &c.thinking_depth
            };
            sqlx::query("UPDATE companion_owner_settings SET friends_thinking_depth=?,friends_thinking_control=? WHERE owner_account_id=?")
                .bind(depth).bind(advertised.selection(depth)).bind(owner).execute(&mut *db).await?;
        }
    }
    Ok(())
}

// Run only inside Store::open's immediate transaction. The new columns mark the
// upgrade, so later writes are native even if a catalog disappears or changes.
pub(crate) async fn upgrade_thinking_levels(db: &mut SqliteConnection) -> Result<()> {
    // Existing rows have no origin marker. Preserve their saved strings. New
    // automatic choices can use provider defaults even if the text is identical.
    let has_origin: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('companion_connections') WHERE name='automatic_depth')",
    )
    .fetch_one(&mut *db)
    .await?;
    if !has_origin {
        sqlx::raw_sql(
            "ALTER TABLE companion_connections ADD COLUMN automatic_depth INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE companion_owner_settings ADD COLUMN friends_automatic_depth INTEGER NOT NULL DEFAULT 0;",
        )
        .execute(&mut *db)
        .await?;
    }
    upgrade_controls(db).await?;
    let current: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('companion_connections') WHERE name='preset_json')",
    )
    .fetch_one(&mut *db)
    .await?;
    if current {
        return Ok(());
    }

    fn legacy_alias(c: &Connection) -> Result<Option<&'static str>> {
        let alias = match c.thinking_depth.trim() {
            "short" | "Short" => "low",
            "long" | "Long" => "high",
            _ => return Ok(None),
        };
        let listed = c.catalog()?.into_iter().find(|m| m.id == c.model_id);
        Ok(listed
            .filter(|m| !m.thinking_levels.contains(&c.thinking_depth))
            .map(|_| alias))
    }

    let connections = sqlx::query_as::<_, Connection>(
        "SELECT * FROM companion_connections WHERE thinking_depth IN ('short','Short','long','Long')",
    )
    .fetch_all(&mut *db)
    .await?;
    for c in connections {
        if let Some(level) = legacy_alias(&c)? {
            sqlx::query("UPDATE companion_connections SET thinking_depth=? WHERE id=?")
                .bind(level)
                .bind(c.id)
                .execute(&mut *db)
                .await?;
        }
    }
    let owners: Vec<String> = sqlx::query_scalar(
        "SELECT owner_account_id FROM companion_owner_settings WHERE friends_thinking_depth IN ('short','Short','long','Long')",
    )
    .fetch_all(&mut *db)
    .await?;
    for owner in owners {
        if let Some(c) = sharing_connection(db, &owner).await?
            && let Some(level) = legacy_alias(&c)?
        {
            sqlx::query("UPDATE companion_owner_settings SET friends_thinking_depth=? WHERE owner_account_id=?")
                .bind(level)
                .bind(owner)
                .execute(&mut *db)
                .await?;
        }
    }
    sqlx::raw_sql(
        "ALTER TABLE companion_connections ADD COLUMN preset_json TEXT;
        ALTER TABLE companion_connections ADD COLUMN model_chosen INTEGER NOT NULL DEFAULT 0;",
    )
    .execute(db)
    .await?;
    Ok(())
}

impl Companion {
    /// An acquisition is owned by an account, not by a long-lived browser session.
    pub async fn active_reader(&self, account: &str) -> Result<Reader> {
        let (epoch, owner): (i64, bool) = sqlx::query_as(
            "SELECT auth_epoch,role='owner' FROM accounts WHERE id=? AND revoked_at IS NULL",
        )
        .bind(account)
        .fetch_optional(&self.store.db)
        .await?
        .ok_or(Error::Forbidden)?;
        Ok(Reader {
            id: account.into(),
            epoch,
            owner,
        })
    }

    async fn pick_connection(&self, reader: &Reader) -> Result<(Connection, String)> {
        let mut tx = self.store.begin(reader, false).await?;
        let (c, grant) = if let Some(c) = personal(&mut tx, &reader.id).await? {
            (c, 0)
        } else {
            let c = shared(&mut tx, &reader.id)
                .await?
                .ok_or(Error::Disconnected)?;
            let grant:i64=sqlx::query_scalar("SELECT updated_at FROM companion_friend_grants WHERE owner_account_id=? AND friend_account_id=? AND enabled=1")
                .bind(&c.account_id).bind(&reader.id).fetch_one(&mut *tx).await?;
            (c, grant)
        };
        let updated: i64 =
            sqlx::query_scalar("SELECT updated_at FROM companion_connections WHERE id=?")
                .bind(&c.id)
                .fetch_one(&mut *tx)
                .await?;
        tx.commit().await?;
        let revision = format!("{}:{}:{}:{}", reader.epoch, c.id, updated, grant);
        Ok((c, revision))
    }

    pub async fn pick_scope(&self, reader: &Reader) -> Result<(String, String)> {
        let (c, revision) = self.pick_connection(reader).await?;
        Ok((revision, c.model_id))
    }

    pub async fn pick_candidate(
        self: &Arc<Self>,
        reader: &Reader,
        input: crate::pick::Input,
    ) -> Result<String> {
        tokio::time::timeout(Duration::from_secs(5), async {
            let (c, revision) = self.pick_connection(reader).await?;
            if input.scope != (revision, c.model_id.clone()) {
                return Err(Error::Disconnected);
            }
            let (text, schema) = input.request()?;
            let model = c.model()?;
            let key = self.access_token(reader, &c).await?;
            let provider = HttpProvider::with_access(
                c.provider_kind,
                &c.base_url,
                key,
                c.managed || c.provider_kind.device(),
            )
            .await?;
            if self.pick_scope(reader).await? != input.scope {
                return Err(Error::Disconnected);
            }
            let raw = provider.pick(&model, &text, &schema).await?;
            input.validate(&raw)?;
            if self.pick_scope(reader).await? != input.scope {
                return Err(Error::Disconnected);
            }
            Ok(raw)
        })
        .await
        .map_err(|_| Error::Provider)?
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listed_and_custom_effort_strings_reach_the_request_body() {
        let levels = ["none", "short", "long", "deliberate"];
        let base = default_base(Kind::ResponsesApi).unwrap();
        let client = reqwest::Client::new();
        let listed = model_info(
            "listed",
            Kind::ResponsesApi,
            base,
            &json!({"reasoning_efforts":levels}),
        );
        let plain = model_info("reader", Kind::ResponsesApi, base, &json!({"id":"reader"}));
        let custom = model_info("custom-reader", Kind::ResponsesApi, base, &Value::Null);
        assert!(!plain.supports_thinking_depth && !custom.supports_thinking_depth);
        for level in levels {
            for model in [&listed, &plain, &custom] {
                let turn =
                    crate::wire::Turn::new(model, level, ThinkingControl::Levels, None).unwrap();
                let request = turn
                    .responses(
                        &client,
                        base,
                        Kind::ResponsesApi,
                        &Access::Key(String::new()),
                        false,
                    )
                    .unwrap()
                    .build()
                    .unwrap();
                let body: Value =
                    serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
                assert_eq!(body["model"], model.id);
                assert_eq!(body["reasoning"]["effort"], level);
            }
        }
    }
}
