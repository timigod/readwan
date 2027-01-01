use readwan_acquire::{
    clock::BoxFuture,
    selector::{CandidateSelector, Scope},
};
use readwan_companion::{Companion, pick::Input};
use serde_json::Value;
use std::sync::Arc;

pub(super) struct Connected(pub Arc<Companion>);

impl CandidateSelector for Connected {
    fn scope<'a>(&'a self, account: &'a str) -> BoxFuture<'a, Option<Scope>> {
        Box::pin(async move {
            let reader = self.0.active_reader(account).await.ok()?;
            let (revision, model) = self.0.pick_scope(&reader).await.ok()?;
            Some(Scope { revision, model })
        })
    }
    fn pick<'a>(&'a self, account: &'a str, scope: &'a Scope, input: Value) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            let reader = self.0.active_reader(account).await.ok()?;
            let mut input: Input = serde_json::from_value(input).ok()?;
            input.scope = (scope.revision.clone(), scope.model.clone());
            self.0.pick_candidate(&reader, input).await.ok()
        })
    }
}
