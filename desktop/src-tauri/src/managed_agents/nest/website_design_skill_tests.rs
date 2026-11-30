//! A lead the owner approved for design reaches the designer agent through an Outreach notice.
//! The skill is what tells that agent to claim jobs in a loop and to always finish or fail a
//! claimed lead. These tests go through the real writer ([`ensure_nest_at`]), so dropping the
//! section, a command or a rule fails here.

use super::*;

fn section() -> &'static str {
    let skill = COLONY_CLI_SKILL_MD;
    let start = skill
        .find("## Website design")
        .expect("the website design section exists");
    let rest = &skill[start..];
    let end = rest[3..].find("\n## ").map_or(rest.len(), |at| at + 3);
    &rest[..end]
}

#[test]
fn skill_teaches_every_design_and_hosting_command() {
    for command in [
        "colony whatsapp design next",
        "colony whatsapp design ready <number> --canvas",
        "colony whatsapp design failed <number> --reason",
        "colony whatsapp design host-next",
        "colony whatsapp design hosted <number> --site",
        "colony whatsapp design host-failed <number> --reason",
    ] {
        assert!(
            section().contains(command),
            "the skill is missing: {command}"
        );
    }
}

#[test]
fn skill_ties_each_loop_to_its_notice_and_ends_it_on_no_contact() {
    let section = section();
    assert!(section.contains("`design_requested`"));
    assert!(section.contains("`design_host_requested`"));
    assert!(section.contains("until it prints `{\"contact\": null}`"));
    assert!(section.contains("Never leave a claimed lead without one of the two"));
    assert!(section.contains("Approving a design is the owner's, never yours"));
}

#[test]
fn skill_names_no_business() {
    // The section is generic: how to design and host is in the agent's own instructions.
    let section = section().to_lowercase();
    for name in ["signal story", "signalstory"] {
        assert!(!section.contains(name), "the section names {name}");
    }
}

#[test]
fn skill_written_by_the_previous_release_is_regenerated_with_the_design_section() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join(".colony");
    ensure_nest_at(&root).unwrap();

    // What the previous release left on disk: the skill without the section, at version 28.
    let skill_dir = root.join(CANONICAL_SKILL_DIR);
    fs::write(skill_dir.join("SKILL.md"), "# old skill without design").unwrap();
    fs::write(skill_dir.join(".skill-version"), "28\n").unwrap();

    ensure_nest_at(&root).unwrap();

    let refreshed = fs::read_to_string(skill_dir.join("SKILL.md")).unwrap();
    assert!(
        refreshed.contains("## Website design"),
        "adding the section must bump NEST_SKILL_VERSION so existing nests pick it up"
    );
}
