pub struct Namespace {
    pub tenant_id: String,
    pub resource_path: String,
}

pub fn parse_namespace(path: &str) -> Namespace {
    let path = path.trim_start_matches('/');
    let slash_pos = path.find('/');
    match slash_pos {
        Some(pos) => Namespace {
            tenant_id: path[..pos].to_string(),
            resource_path: path[pos + 1..].to_string(),
        },
        None => Namespace {
            tenant_id: path.to_string(),
            resource_path: String::new(),
        },
    }
}

pub fn format_path(ns: &Namespace) -> String {
    if ns.resource_path.is_empty() {
        format!("/{}", ns.tenant_id)
    } else {
        format!("/{}/{}", ns.tenant_id, ns.resource_path)
    }
}
