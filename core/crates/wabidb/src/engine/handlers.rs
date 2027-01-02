//! Which projection takes which events.

use crate::domain_modules::{DomainHandler, DomainModule};
use crate::error::{Result, WabiError};
use crate::projections::handler::{DispatchTable, Projection};
use crate::projections::*;
use std::sync::Arc;

/// The projections of the server, then one for each domain module.
pub(crate) fn all(modules: &[DomainModule]) -> Result<DispatchTable> {
    let mut handlers = own();
    handlers.extend(modules.iter().map(|module| -> Arc<dyn Projection> { Arc::new(DomainHandler::new(module.clone())) }));
    DispatchTable::new(handlers).map_err(|error| match error {
        WabiError::InternalInvariantViolated { invariant } if !modules.is_empty() => {
            WabiError::Validation { command: "register_domain_module".into(), reason: invariant }
        }
        other => other,
    })
}

fn own() -> Vec<Arc<dyn Projection>> {
    vec![
        Arc::new(album_items::AlbumItemsProjection),
        Arc::new(albums::AlbumProjection),
        Arc::new(audit::AuditProjection),
        Arc::new(auth_revocations::AuthRevocationsProjection),
        Arc::new(badges::BadgesProjection),
        Arc::new(call_participants::CallParticipantsProjection),
        Arc::new(call_sessions::CallSessionsProjection),
        Arc::new(call_signals::CallSignalsProjection),
        Arc::new(channel_members::ChannelMembersProjection),
        Arc::new(channels::ChannelProjection),
        Arc::new(community_roster::CommunityRosterProjection),
        Arc::new(deleted_rooms::DeletedRoomsProjection),
        Arc::new(dm_identities::DmIdentitiesProjection),
        Arc::new(dm_message_recipients::DmMessageRecipientsProjection),
        Arc::new(dm_messages::DmMessagesProjection),
        Arc::new(emotes::EmotesProjection),
        Arc::new(forum::ForumProjection),
        Arc::new(friends::FriendsProjection),
        Arc::new(gallery::GalleryFeedbackProjection),
        Arc::new(gallery::GalleryWorkProjection),
        Arc::new(game_profiles::GameProfilesProjection),
        Arc::new(incidents::IncidentProjection),
        Arc::new(keep_times::KeepTimesProjection),
        Arc::new(layouts::LayoutsProjection),
        Arc::new(lore::LoreBindingProjection),
        Arc::new(lore::LoreCommitProjection),
        Arc::new(lore::LoreFileChangeProjection),
        Arc::new(lore::LorePromoteProjection),
        Arc::new(lore::LoreRepoProjection),
        Arc::new(lore::LoreTokenProjection),
        Arc::new(meeting_hours::HoursErasedProjection),
        Arc::new(meeting_hours::HoursGivenProjection),
        Arc::new(meeting_hours::QuestionProjection),
        Arc::new(meetings::MeetingAnswerProjection),
        Arc::new(meetings::MeetingProjection),
        Arc::new(meetings::MeetingsEndedProjection),
        Arc::new(messages::MessagesProjection),
        Arc::new(noop::NoopProjection),
        Arc::new(owner::OwnerProjection),
        Arc::new(payments::PaymentsProjection),
        Arc::new(project_decisions::ProjectDecisionProjection),
        Arc::new(project_handovers::ProjectHandoverProjection),
        Arc::new(project_reviews::ProjectReviewProjection),
        Arc::new(project_rules::ProjectRuleProjection),
        Arc::new(project_runs::ProjectRunProjection),
        Arc::new(project_runs::ProjectWorkerProjection),
        Arc::new(project_tasks::ProjectTaskProjection),
        Arc::new(reactions::ReactionsProjection),
        Arc::new(recovery_codes::RecoveryCodesProjection),
        Arc::new(room_placement::RoomPlacementProjection),
        Arc::new(server_notes::ServerNotesProjection),
        Arc::new(service_access::ServiceAccessProjection),
        Arc::new(upload_assets::UploadAssetsProjection),
        Arc::new(upload_revocations::UploadRevocationsProjection),
        // Takes `user_deleted` alone, and removes the account from the tables
        // of the others too.
        Arc::new(user_deletion::UserDeletionProjection),
        Arc::new(users::UsersProjection),
        Arc::new(voice_restrictions::VoiceRestrictionsProjection),
        Arc::new(webhooks::WebhooksProjection),
        Arc::new(whiteboard_docs::WhiteboardDocsProjection),
        Arc::new(wiki::WikiProjection),
        Arc::new(wiki::WikiRevisionProjection),
        Arc::new(workspace::WorkspaceProjection),
        #[cfg(test)]
        Arc::new(test_poison::PoisonProjection),
    ]
}
