import 'dart:convert';

import 'package:nostr/nostr.dart' as nostr;

import '../relay/nostr_models.dart';

final _hex64 = RegExp(r'^[0-9a-f]{64}$');

/// Where an agent works.
enum AgentHome { mac, cloud }

/// What a cloud agent is doing, in the relay's words.
enum AgentPlacementStatus {
  asleep,
  waking,
  working,
  failed,
  outOfCredit,
  notCloudReady,
}

/// The Mac an agent may borrow while it works in the cloud.
class MacHands {
  const MacHands({required this.deviceId, required this.deviceName});

  final String deviceId;

  /// The Mac's computer name, as the Mac reported it.
  final String deviceName;

  @override
  bool operator ==(Object other) =>
      other is MacHands &&
      other.deviceId == deviceId &&
      other.deviceName == deviceName;

  @override
  int get hashCode => Object.hash(deviceId, deviceName);
}

/// The relay-signed placement of one agent (kind 30682), as phones read it.
class AgentPlacement {
  const AgentPlacement({
    required this.agent,
    required this.owner,
    required this.home,
    required this.generation,
    this.status,
    this.cloudModel,
    this.macHands,
    this.macOnline = false,
  });

  final String agent;
  final String owner;
  final AgentHome home;
  final int generation;
  final AgentPlacementStatus? status;
  final String? cloudModel;

  /// The Mac this agent may use while it works in the cloud, or null when
  /// lending is off. Older relays never send it.
  final MacHands? macHands;

  /// The lending Mac has a live heartbeat. Older relays never send it.
  final bool macOnline;

  bool get inCloud => home == AgentHome.cloud;

  /// Lending is on and the cloud agent can borrow a Mac.
  bool get lendsMac => inCloud && macHands != null;
}

/// The `d` tag of an agent's placement head: its pubkey, lowercased.
String agentPlacementDTag(String agentPubkey) => agentPubkey.toLowerCase();

/// Reads one relay-signed placement head. Anything that is not signed by the
/// relay, is not at the agent's own coordinate, or breaks the contract is
/// ignored: a phone must never show a placement it cannot vouch for.
///
/// Fields this build does not know are ignored, so a newer relay does not
/// blank the card on an older phone. `macHands` and `macOnline` are optional.
AgentPlacement? parseAgentPlacementHead(NostrEvent event, String relaySelf) {
  final relay = relaySelf.toLowerCase();
  if (!_hex64.hasMatch(relay) ||
      event.kind != EventKind.agentPlacementHead ||
      event.pubkey.toLowerCase() != relay ||
      !eventHasValidSignature(event)) {
    return null;
  }
  final dTags = [
    for (final tag in event.tags)
      if (tag.length >= 2 && tag[0] == 'd') tag[1],
  ];
  if (dTags.length != 1) return null;

  final Object? decoded;
  try {
    decoded = jsonDecode(event.content);
  } on FormatException {
    return null;
  }
  if (decoded is! Map) return null;

  final agent = decoded['agent'];
  final owner = decoded['owner'];
  final generation = decoded['generation'];
  final home = switch (decoded['home']) {
    'mac' => AgentHome.mac,
    'cloud' => AgentHome.cloud,
    _ => null,
  };
  final rawStatus = decoded['status'];
  final status = switch (rawStatus) {
    'asleep' => AgentPlacementStatus.asleep,
    'waking' => AgentPlacementStatus.waking,
    'working' => AgentPlacementStatus.working,
    'failed' => AgentPlacementStatus.failed,
    'outOfCredit' => AgentPlacementStatus.outOfCredit,
    'notCloudReady' => AgentPlacementStatus.notCloudReady,
    _ => null,
  };
  final cloudModel = decoded['cloudModel'];
  if (decoded['schema'] != 1 ||
      agent is! String ||
      !_hex64.hasMatch(agent) ||
      owner is! String ||
      !_hex64.hasMatch(owner) ||
      home == null ||
      generation is! int ||
      generation < 0 ||
      (rawStatus != null && status == null) ||
      (cloudModel != null && cloudModel is! String) ||
      dTags.single != agentPlacementDTag(agent)) {
    return null;
  }

  final macHands = _readMacHands(decoded['macHands']);
  if (decoded['macHands'] != null && macHands == null) return null;
  final macOnline = decoded['macOnline'];
  if (macOnline != null && macOnline is! bool) return null;

  return AgentPlacement(
    agent: agent,
    owner: owner,
    home: home,
    generation: generation,
    status: status,
    cloudModel: cloudModel as String?,
    macHands: macHands,
    macOnline: macOnline == true,
  );
}

/// The newest placement per agent: the highest generation wins, never the
/// latest `created_at`, because the relay orders placements by generation.
Map<String, AgentPlacement> newestAgentPlacements(
  Iterable<NostrEvent> events,
  String relaySelf,
) {
  final newest = <String, AgentPlacement>{};
  final newestEvent = <String, NostrEvent>{};
  for (final event in events) {
    final parsed = parseAgentPlacementHead(event, relaySelf);
    if (parsed == null) continue;
    final known = newest[parsed.agent];
    // `macHands` and `macOnline` do not bump the generation, so a head with
    // the same generation but a later write is the newer one.
    final isNewer =
        known == null ||
        parsed.generation > known.generation ||
        (parsed.generation == known.generation &&
            event.createdAt >= newestEvent[parsed.agent]!.createdAt);
    if (!isNewer) continue;
    newest[parsed.agent] = parsed;
    newestEvent[parsed.agent] = event;
  }
  return newest;
}

MacHands? _readMacHands(Object? value) {
  if (value is! Map) return null;
  final deviceId = value['deviceId'];
  final deviceName = value['deviceName'];
  if (deviceId is! String ||
      !RegExp(r'^[A-Za-z0-9-]{1,64}$').hasMatch(deviceId) ||
      deviceName is! String ||
      deviceName.trim().isEmpty ||
      deviceName.runes.length > 80) {
    return null;
  }
  return MacHands(deviceId: deviceId, deviceName: deviceName);
}

/// The event id and author match its signed form.
bool eventHasValidSignature(NostrEvent event) {
  try {
    final verified = nostr.Event.fromJson(jsonEncode(event.toJson()));
    return verified.id == event.id &&
        verified.pubkey.toLowerCase() == event.pubkey.toLowerCase();
  } on Object {
    return false;
  }
}
