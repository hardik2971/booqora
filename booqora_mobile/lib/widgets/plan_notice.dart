import 'package:flutter/material.dart';

import '../core/format.dart';
import '../data/session.dart';
import 'common.dart';

/// The workspace's plan status: read-only, payment overdue or trial days left.
/// Information only: the app has no purchase screens or links (plans are managed elsewhere).
class PlanNotice extends StatelessWidget {
  const PlanNotice({super.key});

  @override
  Widget build(BuildContext context) {
    final s = Session.instance;
    final p = s.plan;
    if (p == null || !s.hasWorkspace) return const SizedBox.shrink();
    final (String text, Tone tone, IconData icon)? n = switch (p) {
      _ when !p.active => (
          "This workspace's plan has ended, so it is read-only for now. Your data is safe.",
          Tone.danger,
          Icons.lock_outline_rounded,
        ),
      _ when p.status == 'past_due' => (
          "The last payment for this workspace's plan did not go through.",
          Tone.warning,
          Icons.error_outline_rounded,
        ),
      _ when p.trialing => (
          'Free trial of the ${p.planName} plan: ${p.trialDaysLeft} day${p.trialDaysLeft == 1 ? '' : 's'} left'
              '${p.trialEndsAt != null ? ' (until ${Fmt.date(p.trialEndsAt)})' : ''}.',
          Tone.brand,
          Icons.hourglass_bottom_rounded,
        ),
      _ => null,
    };
    if (n == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
      child: InfoBanner(n.$1, tone: n.$2, icon: n.$3),
    );
  }
}
