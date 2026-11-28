import 'agent_placement_records.dart';

/// The exact words of the cloud-brain surfaces (plan, Global Constraints).
/// One place, so the profile card, the chat header and the message cards
/// cannot drift apart.
const agentHomeMacLabel = 'This Mac';
const agentHomeCloudLabel = 'Cloud';

String whereAgentWorksTitle(String name) => 'Where $name works';

const useThisMacTitle = "Use this Mac when it's on";

String useThisMacDescription(String name, String mac) =>
    '$name can open your files and programs on $mac while Colony is open on '
    'it. Only your messages can make it.';

const macConnectedLabel = 'Mac connected';
const macIsOffLabel = 'Mac is off';
const inTheCloudLabel = 'In the cloud';

String cloudUntilMacBack(String name) =>
    '$name works on its cloud computer until your Mac is back';

const needsYourMacTitle = 'Needs your Mac';
const needsMacFinishLine = "I'll finish this when your Mac is back.";
const notifyMeAction = 'Notify me';
const cancelAction = 'Cancel';
const macTaskDoneTitle = 'Done';
const macTaskCancelledTitle = 'Cancelled';

/// Cancel pending and failure lines (not in the plan copy list).
const cancellingLabel = 'Cancelling';
const cancelFailedMessage = 'Could not cancel. Try again.';
const notifyFailedMessage = 'Could not save. Try again.';

/// The owner message a Cancel tap sends (contract update U1).
const cancelMacWaitMessage = 'Cancel this, please.';

/// What a cloud agent is doing right now, as a short badge.
String? agentStatusLabel(AgentPlacementStatus? status) => switch (status) {
  AgentPlacementStatus.asleep => 'Asleep',
  AgentPlacementStatus.waking => 'Waking',
  AgentPlacementStatus.working => 'Working',
  AgentPlacementStatus.failed => 'Could not start',
  AgentPlacementStatus.outOfCredit => 'Out of AI credit',
  AgentPlacementStatus.notCloudReady || null => null,
};

/// The line beside the status badge.
String? agentStatusLine(AgentPlacementStatus? status) => switch (status) {
  AgentPlacementStatus.asleep => 'Wakes when you message',
  AgentPlacementStatus.waking => 'Starting up',
  AgentPlacementStatus.working => 'Answering now',
  AgentPlacementStatus.failed => 'Try again, or move back to This Mac',
  AgentPlacementStatus.outOfCredit => 'Top up to keep going',
  AgentPlacementStatus.notCloudReady || null => null,
};

const _brandWords = {'deepseek': 'DeepSeek', 'openai': 'OpenAI', 'gpt': 'GPT'};

/// "deepseek/deepseek-v4.1-flash" reads as "DeepSeek V4.1 Flash".
String cloudModelLabel(String modelId) {
  if (modelId == 'colony-free') return 'Free (default)';
  final name = modelId.split('/').last;
  return name
      .split(RegExp(r'[-_]'))
      .where((word) => word.isNotEmpty)
      .map((word) {
        final lower = word.toLowerCase();
        final brand = _brandWords[lower];
        if (brand != null) return brand;
        if (RegExp(r'^v\d').hasMatch(lower)) return 'V${word.substring(1)}';
        return '${word[0].toUpperCase()}${word.substring(1)}';
      })
      .join(' ');
}

/// What the cloud runs an agent with, e.g. "Colony credits · DeepSeek V4.1 Flash".
String? cloudSetupLabel(String? modelId) {
  if (modelId == null) return null;
  if (modelId == 'colony-free') return 'Free AI';
  return 'Colony credits · ${cloudModelLabel(modelId)}';
}

/// The chat header line for an agent, or null when the agent works on a Mac
/// (the header keeps its usual line).
String? agentHeaderStatus(AgentPlacement? placement) {
  if (placement == null || !placement.inCloud) return null;
  if (!placement.lendsMac) return inTheCloudLabel;
  return placement.macOnline
      ? '$inTheCloudLabel · $macConnectedLabel'
      : '$inTheCloudLabel · $macIsOffLabel';
}

/// Step chip tails, under the exact words of the plan.
String onMacStep(String? mac) => 'on ${mac ?? 'your Mac'}';
const inTheCloudStep = 'in the cloud';
String moreSteps(int n) => '+$n more';
