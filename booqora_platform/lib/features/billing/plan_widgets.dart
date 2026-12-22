import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:provider/provider.dart';

import '../../core/format.dart';
import '../../core/theme.dart';
import '../../data/db.dart';
import '../../data/session.dart';

/// Explains why a change was refused by the plan, with a way to the plans page for the owner.
Future<void> showPlanLimitDialog(BuildContext context, PlanLimitException e) {
  final owner = Session.instance.isOwner;
  return showDialog<void>(
    context: context,
    builder: (c) => AlertDialog(
      icon: const Icon(Icons.workspace_premium_outlined, color: AppColors.primary, size: 32),
      title: Text(Session.instance.readOnly ? 'Your plan has ended' : 'Plan limit reached'),
      content: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 420), child: Text(e.message)),
      actions: [
        TextButton(onPressed: () => Navigator.pop(c), child: Text(owner && e.upgrade ? 'Not now' : 'OK')),
        if (owner && e.upgrade)
          FilledButton(
            onPressed: () {
              Navigator.pop(c);
              context.go('/settings/billing');
            },
            child: const Text('View plans'),
          ),
      ],
    ),
  );
}

/// Shows [e] as the plan dialog when it is a plan refusal; returns false for any other error.
Future<bool> handlePlanError(BuildContext context, Object e) async {
  if (e is! PlanLimitException) return false;
  if (context.mounted) await showPlanLimitDialog(context, e);
  return true;
}

/// Thin bar at the top of the app: trial days left, a failed payment, or read-only mode.
class PlanBanner extends StatelessWidget {
  const PlanBanner({super.key});

  @override
  Widget build(BuildContext context) {
    final s = context.watch<Session>();
    final b = s.billing;
    if (b == null) return const SizedBox.shrink();
    final owner = s.isOwner;
    final (String text, Color fg, Color bg, IconData icon)? v = !b.active
        ? (
            owner
                ? 'Your plan has ended, so this workspace is read-only. Choose a plan to make changes again.'
                : 'This workspace is read-only because its plan has ended. Ask the owner to choose a plan.',
            AppColors.danger,
            AppColors.dangerSoft,
            Icons.lock_outline
          )
        : b.status == 'past_due'
            ? (
                owner
                    ? 'Your last plan payment failed. Update your payment details to keep access.'
                    : 'The last plan payment failed. The workspace owner has been asked to update it.',
                AppColors.warning,
                AppColors.warningSoft,
                Icons.credit_card_off_outlined
              )
            : b.trialing
                ? (
                    'Free trial of the ${b.planName} plan: ${b.trialDaysLeft} day${b.trialDaysLeft == 1 ? '' : 's'} left'
                        '${b.trialEndsAt != null ? ' (until ${Fmt.date(b.trialEndsAt!)})' : ''}.',
                    AppColors.primary,
                    AppColors.primarySoft,
                    Icons.hourglass_bottom_outlined
                  )
                : null;
    if (v == null) return const SizedBox.shrink();
    final loc = GoRouterState.of(context).uri.path;
    return Material(
      color: v.$3,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
        child: Row(children: [
          Icon(v.$4, color: v.$2, size: 18),
          const SizedBox(width: 10),
          Expanded(child: Text(v.$1, style: const TextStyle(color: AppColors.ink, fontSize: 13, fontWeight: FontWeight.w500))),
          if (owner && loc != '/settings/billing')
            TextButton(
              onPressed: () => context.go('/settings/billing'),
              style: TextButton.styleFrom(foregroundColor: v.$2, visualDensity: VisualDensity.compact),
              child: Text(b.trialing && b.active ? 'Choose a plan' : 'Manage plan'),
            ),
        ]),
      ),
    );
  }
}

/// "3 of 5 used" with a bar. [limit] -1 = unlimited.
class UsageMeter extends StatelessWidget {
  final String label;
  final IconData icon;
  final int used;
  final int limit;
  const UsageMeter({super.key, required this.label, required this.icon, required this.used, required this.limit});

  @override
  Widget build(BuildContext context) {
    final unlimited = limit < 0;
    final ratio = unlimited || limit == 0 ? 0.0 : (used / limit).clamp(0.0, 1.0);
    final full = !unlimited && used >= limit;
    final color = full ? AppColors.danger : (ratio >= 0.8 ? AppColors.warning : AppColors.primary);
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(color: AppColors.bg, borderRadius: BorderRadius.circular(12)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Icon(icon, color: AppColors.primary, size: 20),
          const SizedBox(width: 10),
          Expanded(child: Text(label, style: const TextStyle(color: AppColors.inkSoft))),
          Text(unlimited ? '${Fmt.integer(used)} · Unlimited' : '${Fmt.integer(used)} of ${Fmt.integer(limit)}',
              style: TextStyle(fontWeight: FontWeight.w800, color: full ? AppColors.danger : AppColors.ink)),
        ]),
        const SizedBox(height: 10),
        ClipRRect(
          borderRadius: BorderRadius.circular(4),
          child: LinearProgressIndicator(
            value: unlimited ? 0 : ratio,
            minHeight: 6,
            backgroundColor: AppColors.border,
            valueColor: AlwaysStoppedAnimation(color),
          ),
        ),
      ]),
    );
  }
}

/// Price text such as "₹999 / month".
String planPrice(num amount, String currency, String interval) {
  final sym = const {'INR': '₹', 'USD': '\$', 'EUR': '€', 'GBP': '£', 'AUD': 'A\$', 'CAD': 'C\$', 'SGD': 'S\$', 'AED': 'AED '}[currency] ?? '$currency ';
  final v = amount == amount.roundToDouble() ? amount.toInt().toString() : amount.toStringAsFixed(2);
  return '$sym${_group(v)} / ${interval == 'year' ? 'year' : 'month'}';
}

String _group(String v) {
  final parts = v.split('.');
  final s = parts[0].replaceAllMapped(RegExp(r'\B(?=(\d{3})+(?!\d))'), (m) => ',');
  return parts.length > 1 ? '$s.${parts[1]}' : s;
}

/// "Unlimited" or "5 team members".
String limitText(int n, String noun) => n < 0 ? 'Unlimited ${noun}s' : '${Fmt.integer(n)} $noun${n == 1 ? '' : 's'}';
