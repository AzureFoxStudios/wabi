LEAD GROUP upserts-incidents

=== L05: update methods that create a missing record can alias a record into another channel ===
These adapter methods create the record when the id is absent: update_incident (core/crates/wabi-server/src/adapter/mod.rs:~3045-3099), update_wiki_page (~2574-2594), update_forum_post (~2820-2839), edit_gallery_work (~3852-3868). Find any others of the same shape in src/adapter/. Then check EVERY caller (HTTP handlers, socket handlers, bot / project-assistant / Lore paths): does each first load the record under the authorised channel and return 404 when it is not there? Report each caller that does not.

=== L28: any channel member can edit or resolve another member's incident ===
`update_incident` and `resolve_incident` (core/crates/wabi-server/src/api/incidents.rs:~100-166) require participation only, with no author or moderator check. Compare with forum and gallery, which require author-or-moderator. Deliberate (incidents are shared tickets) or a gap?
