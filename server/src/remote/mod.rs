//! 원격 PC 지원: 업로드 색인 · 작업 전달 · 접속 관리
pub mod access;
pub mod projects;
pub mod tasks;

use axum::Router;

use crate::AppState;

pub fn router() -> Router<AppState> {
    projects::router().merge(tasks::router()).merge(access::router())
}
