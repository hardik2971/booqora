import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/format.dart';
import '../../core/theme.dart';
import '../../data/billing.dart';
import '../../data/db.dart';
import '../../data/schema.dart';
import '../../data/session.dart';
import '../../widgets/anim.dart';
import '../../widgets/common.dart';
import '../billing/plan_widgets.dart';
import 'settings_kit.dart';

/// Settings → Plan & billing: the workspace's subscription with the platform owner.
/// Every change goes through the `billing` Cloud Function; the page only shows the result.
class BillingSettings extends StatefulWidget {
  const BillingSettings({super.key});

  @override
  State<BillingSettings> createState() => _BillingSettingsState();
}

class _BillingSettingsState extends State<BillingSettings> {
  late Future<BillingInfo> _info;
  String _interval = 'month';
  String? _busy; // plan id or action being run

  String get _wid => Db.wid;

  @override
  void initState() {
    super.initState();
    final q = Uri.base.queryParameters;
    if (q['checkout'] == 'success') {
      _info = Billing.sync(_wid, checkoutSessionId: q['cs']);
      _info.then((i) {
        if (!mounted) return;
        final ok = i.billing?.hasSubscription == true && i.billing?.status != 'expired';
        toast(context, ok ? 'Payment received. Your ${i.billing?.planName ?? ''} plan is active.' : 'We are confirming your payment. This can take a minute.');
        context.go('/settings/billing');
      }).catchError((Object e) {
        if (mounted) toast(context, friendlyError(e), error: true);
      });
    } else {
      _info = Billing.status(_wid);
      if (q['checkout'] == 'cancelled') {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (!mounted) return;
          toast(context, 'Checkout cancelled. Your plan has not changed.');
          context.go('/settings/billing');
        });
      }
    }
    _info.then((i) {
      if (mounted && i.billing?.interval == 'year') setState(() => _interval = 'year');
    }).catchError((_) {});
  }

  void _reload() => setState(() => _info = Billing.status(_wid));

  Future<void> _run(String key, Future<void> Function() fn, {String? done}) async {
    setState(() => _busy = key);
    try {
      await fn();
      if (mounted && done != null) toast(context, done);
    } catch (e) {
      if (mounted) toast(context, friendlyError(e), error: true);
    } finally {
      if (mounted) {
        setState(() => _busy = null);
        _reload();
      }
    }
  }

  Future<void> _choose(BillingInfo info, Plan p) async {
    final b = info.billing;
    final paying = b != null && b.hasSubscription && const ['active', 'past_due'].contains(b.status);
    if (p.free) {
      final ok = await confirmDialog(context,
          title: 'Switch to ${p.name}?',
          message: paying
              ? 'Your paid plan is cancelled and stays active until ${b.currentPeriodEnd != null ? Fmt.date(b.currentPeriodEnd!) : 'the end of the period'}. Then the workspace moves to ${p.name}.'
              : 'Your workspace moves to the ${p.name} plan now, with its limits.',
          confirmLabel: 'Switch');
      if (!ok) return;
      await _run(p.id, () => Billing.action(_wid, 'selectFree', {'planId': p.id}), done: paying ? 'Scheduled: ${p.name} starts when the paid period ends' : 'You are now on the ${p.name} plan');
      return;
    }
    final price = planPrice(p.price(_interval), info.config.currency, _interval);
    if (paying) {
      final ok = await confirmDialog(context,
          title: 'Change to ${p.name}?',
          message: info.config.gateway == 'stripe' && b.gateway == 'stripe'
              ? 'Your subscription changes to ${p.name} ($price). The difference for the rest of this period is added to your next invoice.'
              : 'You pay for ${p.name} ($price) now. Your current subscription is cancelled as soon as the new one is paid.',
          confirmLabel: 'Change plan');
      if (!ok) return;
    }
    setState(() => _busy = p.id);
    try {
      final r = await Billing.checkout(_wid, p.id, _interval);
      if (!mounted) return;
      switch (r) {
        case CheckoutOutcome.redirecting:
          return; // the browser opens the payment page
        case CheckoutOutcome.activated:
        case CheckoutOutcome.changed:
          toast(context, 'You are now on the ${p.name} plan');
        case CheckoutOutcome.pending:
          toast(context, 'Payment received. We are confirming it with the gateway; this page updates by itself.');
        case CheckoutOutcome.cancelled:
          toast(context, 'Payment cancelled. Your plan has not changed.');
      }
    } catch (e) {
      if (mounted) toast(context, friendlyError(e), error: true);
    }
    if (mounted) {
      setState(() => _busy = null);
      _reload();
    }
  }

  Future<void> _cancel(BillingState b) async {
    final ok = await confirmDialog(context,
        title: 'Cancel your subscription?',
        message: 'You keep the ${b.planName} plan until ${b.currentPeriodEnd != null ? Fmt.date(b.currentPeriodEnd!) : 'the end of the paid period'}. '
            'After that the workspace moves to the free plan, or becomes read-only if there is none. Nothing is deleted.',
        confirmLabel: 'Cancel subscription',
        danger: true);
    if (ok) await _run('cancel', () => Billing.action(_wid, 'cancel'), done: 'Your subscription will end at the end of the period');
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: Session.instance,
      builder: (context, _) => FutureBuilder<BillingInfo>(
        future: _info,
        builder: (context, snap) {
          final children = <Widget>[];
          if (snap.hasError) {
            children.add(InfoBanner(friendlyError(snap.error!), tone: Tone.danger, actionLabel: 'Try again', onAction: _reload));
          } else if (!snap.hasData) {
            children.add(const LoadingView(rows: 4));
          } else {
            children.addAll(_content(snap.data!));
          }
          return SettingsView(title: 'Plan & billing', subtitle: 'Your plan with ${snap.data?.config.companyName ?? 'the platform'}, its limits and your invoices.', children: children);
        },
      ),
    );
  }

  List<Widget> _content(BillingInfo info) {
    final s = Session.instance;
    // The live document is newer than the last call when a webhook just arrived.
    final b = s.billing ?? info.billing;
    if (b == null) {
      return [
        const InfoBanner('Your workspace has full access. There are no plans or plan payments on this platform.', tone: Tone.success, icon: Icons.verified_outlined).enter(0),
      ];
    }
    final usedMembers = s.usage != null ? s.used(C.members) : (info.usedMembers ?? 0);
    final usedProducts = s.usage != null ? s.used(C.products) : (info.usedProducts ?? 0);
    return [
      if (info.config.enabled && info.config.mode == 'test')
        InfoBanner('Test mode: plan payments use ${info.config.gatewayName}\'s test mode. No real money is charged.', tone: Tone.warning, icon: Icons.science_outlined).enter(0),
      if (info.config.enabled && info.config.mode == 'test') const SizedBox(height: 16),
      _currentCard(info, b).enter(1),
      const SizedBox(height: 16),
      LayoutBuilder(builder: (context, c) {
        final two = c.maxWidth > 560;
        final w = two ? (c.maxWidth - 12) / 2 : c.maxWidth;
        return Wrap(spacing: 12, runSpacing: 12, children: [
          SizedBox(width: w, child: UsageMeter(label: 'Team members', icon: Icons.group_outlined, used: usedMembers, limit: b.limits.members)),
          SizedBox(width: w, child: UsageMeter(label: 'Products', icon: Icons.inventory_2_outlined, used: usedProducts, limit: b.limits.products)),
        ]);
      }).enter(2),
      if (!b.complimentary && info.plans.isNotEmpty) ...[
        const SizedBox(height: 28),
        LayoutBuilder(builder: (context, c) {
          final subtitle = info.canManage ? 'Prices in ${info.config.currency}. Taxes may apply.' : 'Only the workspace owner can change the plan.';
          // On narrow screens the monthly / yearly switch goes under the heading.
          if (c.maxWidth >= 560) return SectionTitle('Plans', subtitle: subtitle, trailing: _intervalToggle(info));
          return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SectionTitle('Plans', subtitle: subtitle),
            _intervalToggle(info),
            const SizedBox(height: 12),
          ]);
        }).enter(3),
        _plansGrid(info, b, usedMembers, usedProducts).enter(4),
      ],
      if (info.invoices.isNotEmpty) ...[
        const SizedBox(height: 28),
        const SectionTitle('Invoices', subtitle: 'Payments for your plan').enter(5),
        _invoices(info.invoices).enter(6),
      ],
    ];
  }

  Widget _currentCard(BillingInfo info, BillingState b) {
    final lines = <String>[
      if (b.trialing && b.active) 'Free trial until ${b.trialEndsAt != null ? Fmt.date(b.trialEndsAt!) : '—'} (${b.trialDaysLeft} day${b.trialDaysLeft == 1 ? '' : 's'} left)',
      if (b.trialing && !b.active) 'Your trial has ended. Choose a plan to keep working.',
      if (b.hasSubscription && b.amount > 0) planPrice(b.amount, b.currency ?? info.config.currency, b.interval ?? 'month'),
      if (b.hasSubscription && b.currentPeriodEnd != null) '${b.cancelAtPeriodEnd ? 'Ends' : 'Renews'} on ${Fmt.date(b.currentPeriodEnd!)}',
      if (b.status == 'past_due') 'The last payment failed. ${b.gateway == 'razorpay' ? 'Razorpay' : 'Stripe'} will try again; pay the open invoice below to avoid interruption.',
      if (b.status == 'expired') 'The workspace is read-only. Your data is safe; choose a plan to make changes again.',
      if (b.complimentary) 'Full access with no limits, given by the platform owner.',
      if (b.pendingPlanId != null) 'Moves to the free plan when the paid period ends.',
    ];
    final owner = info.canManage;
    return AppCard(
      gradient: AppColors.heroGradient,
      padding: const EdgeInsets.all(24),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Row(children: [
          Container(
            width: 52,
            height: 52,
            decoration: BoxDecoration(color: Colors.white.withValues(alpha: 0.14), borderRadius: BorderRadius.circular(14)),
            child: const Icon(Icons.workspace_premium_outlined, color: Colors.white, size: 28),
          ),
          const SizedBox(width: 16),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
              const Text('CURRENT PLAN', style: TextStyle(color: Colors.white60, fontSize: 11, fontWeight: FontWeight.w700, letterSpacing: 0.8)),
              const SizedBox(height: 2),
              Text(b.planName.isEmpty ? 'No plan' : b.planName, style: const TextStyle(color: Colors.white, fontSize: 24, fontWeight: FontWeight.w800)),
            ]),
          ),
          StatusPill(b.pill, label: b.statusLabel),
        ]),
        const SizedBox(height: 12),
        for (final l in lines) Padding(padding: const EdgeInsets.only(top: 4), child: Text(l, style: const TextStyle(color: Colors.white70))),
        if (owner && b.hasSubscription) ...[
          const SizedBox(height: 16),
          Wrap(spacing: 8, runSpacing: 8, children: [
            if (!b.cancelAtPeriodEnd && b.pendingPlanId == null)
              OutlinedButton(
                onPressed: _busy != null ? null : () => _cancel(b),
                style: OutlinedButton.styleFrom(foregroundColor: Colors.white, side: const BorderSide(color: Colors.white38)),
                child: _busy == 'cancel' ? _spinner(Colors.white) : const Text('Cancel subscription'),
              ),
            if ((b.cancelAtPeriodEnd || b.pendingPlanId != null) && b.gateway == 'stripe')
              FilledButton(
                onPressed: _busy != null ? null : () => _run('resume', () => Billing.action(_wid, 'resume'), done: 'Your subscription continues'),
                style: FilledButton.styleFrom(backgroundColor: Colors.white, foregroundColor: AppColors.primaryDeep),
                child: _busy == 'resume' ? _spinner(AppColors.primary) : const Text('Keep my subscription'),
              ),
            TextButton(
              onPressed: _busy != null ? null : () => _run('sync', () => Billing.sync(_wid), done: 'Plan status refreshed'),
              style: TextButton.styleFrom(foregroundColor: Colors.white70),
              child: _busy == 'sync' ? _spinner(Colors.white) : const Text('Refresh status'),
            ),
          ]),
        ],
      ]),
    );
  }

  Widget _spinner(Color c) => SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2, color: c));

  Widget _intervalToggle(BillingInfo info) {
    final saving = info.plans.where((p) => p.monthly > 0 && p.yearly > 0).map((p) => 1 - p.yearly / (p.monthly * 12)).fold<double>(0, (a, b) => b > a ? b : a);
    return SegmentedButton<String>(
      segments: [
        const ButtonSegment(value: 'month', label: Text('Monthly')),
        ButtonSegment(value: 'year', label: Text(saving >= 0.05 ? 'Yearly · save ${(saving * 100).round()}%' : 'Yearly')),
      ],
      selected: {_interval},
      showSelectedIcon: false,
      onSelectionChanged: (v) => setState(() => _interval = v.first),
    );
  }

  Widget _plansGrid(BillingInfo info, BillingState b, int usedMembers, int usedProducts) {
    return LayoutBuilder(builder: (context, c) {
      final cols = c.maxWidth > 900 ? 3 : (c.maxWidth > 560 ? 2 : 1);
      final w = (c.maxWidth - (cols - 1) * 16) / cols;
      return Wrap(spacing: 16, runSpacing: 16, children: [
        for (var i = 0; i < info.plans.length; i++)
          SizedBox(width: w, child: HoverLift(child: _planCard(info, b, info.plans[i], usedMembers, usedProducts).pop(i))),
      ]);
    });
  }

  Widget _planCard(BillingInfo info, BillingState b, Plan p, int usedMembers, int usedProducts) {
    final paying = b.hasSubscription && const ['active', 'past_due'].contains(b.status);
    final onPlan = b.planId == p.id && !b.trialing && b.active;
    final current = onPlan && (p.free || (paying && b.interval == _interval && !b.cancelAtPeriodEnd));
    final tooSmall = (p.limits.members >= 0 && usedMembers > p.limits.members) || (p.limits.products >= 0 && usedProducts > p.limits.products);
    String label;
    String? reason;
    VoidCallback? onTap;
    if (current) {
      label = 'Current plan';
    } else if (!info.canManage) {
      label = p.free ? 'Free' : 'Owner only';
    } else if (!p.free && !info.config.ready) {
      label = 'Not available yet';
      reason = 'The platform owner has not connected a payment gateway yet.';
    } else if (!p.free && !p.offers(_interval)) {
      label = _interval == 'year' ? 'No yearly option' : 'No monthly option';
    } else if (tooSmall) {
      label = 'Too small';
      reason = 'You use more team members or products than this plan allows.';
    } else {
      label = p.free ? 'Switch to ${p.name}' : (paying ? 'Change to ${p.name}' : (b.trialing ? 'Subscribe' : 'Choose ${p.name}'));
      onTap = _busy != null ? null : () => _choose(info, p);
    }
    final price = p.free ? 'Free' : (p.offers(_interval) ? planPrice(p.price(_interval), info.config.currency, _interval) : '—');
    return AppCard(
      padding: const EdgeInsets.all(20),
      color: current ? AppColors.primarySoft.withValues(alpha: 0.5) : null,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Expanded(child: Text(p.name, style: Theme.of(context).textTheme.titleLarge)),
          if (b.planId == p.id && b.trialing && b.active) const StatusPill('scheduled', label: 'On trial'),
        ]),
        if (p.description.isNotEmpty) ...[
          const SizedBox(height: 4),
          Text(p.description, style: const TextStyle(color: AppColors.muted, fontSize: 13)),
        ],
        const SizedBox(height: 12),
        Text(price, style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w800, color: AppColors.ink)),
        const SizedBox(height: 14),
        _feature(Icons.group_outlined, limitText(p.limits.members, 'team member')),
        _feature(Icons.inventory_2_outlined, limitText(p.limits.products, 'product')),
        _feature(p.onlineStore ? Icons.check_circle_outline : Icons.remove_circle_outline, p.onlineStore ? 'Online store bookings' : 'No online store bookings', on: p.onlineStore),
        _feature(p.onlinePayments ? Icons.check_circle_outline : Icons.remove_circle_outline, p.onlinePayments ? 'Online payments from customers' : 'No online payments', on: p.onlinePayments),
        for (final h in p.highlights) _feature(Icons.check, h),
        const SizedBox(height: 16),
        current
            ? OutlinedButton.icon(onPressed: null, icon: const Icon(Icons.check, size: 18), label: Text(label))
            : FilledButton(
                onPressed: onTap,
                child: _busy == p.id ? _spinner(Colors.white) : Text(label),
              ),
        if (reason != null) ...[
          const SizedBox(height: 8),
          Text(reason, style: const TextStyle(color: AppColors.muted, fontSize: 12)),
        ],
      ]),
    );
  }

  Widget _feature(IconData icon, String text, {bool on = true}) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Icon(icon, size: 17, color: on ? AppColors.success : AppColors.muted),
          const SizedBox(width: 8),
          Expanded(child: Text(text, style: TextStyle(fontSize: 13.5, color: on ? AppColors.ink : AppColors.muted))),
        ]),
      );

  Widget _invoices(List<Invoice> list) {
    return AppCard(
      padding: EdgeInsets.zero,
      child: Column(children: [
        for (var i = 0; i < list.length; i++)
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 12),
            decoration: BoxDecoration(border: i == list.length - 1 ? null : const Border(bottom: BorderSide(color: AppColors.border))),
            child: Row(children: [
              Expanded(
                flex: 3,
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(list[i].number.isEmpty ? 'Invoice' : list[i].number, style: const TextStyle(fontWeight: FontWeight.w600)),
                  Text(list[i].date != null ? Fmt.date(list[i].date!) : '', style: const TextStyle(color: AppColors.muted, fontSize: 12)),
                ]),
              ),
              Expanded(flex: 2, child: Text('${list[i].currency} ${list[i].amount.toStringAsFixed(2)}', style: const TextStyle(fontWeight: FontWeight.w600))),
              StatusPill(list[i].status == 'paid' ? 'paid' : 'payment_due', label: list[i].status == 'paid' ? 'Paid' : (list[i].status == 'open' || list[i].status == 'issued' ? 'Due' : Fmt.label(list[i].status))),
              const SizedBox(width: 8),
              if (list[i].url != null)
                IconButton(
                  tooltip: list[i].status == 'paid' ? 'View invoice' : 'Pay invoice',
                  icon: Icon(list[i].status == 'paid' ? Icons.open_in_new : Icons.payment, size: 18),
                  onPressed: () => launchUrl(Uri.parse(list[i].url!), webOnlyWindowName: '_blank'),
                ),
            ]),
          ),
      ]),
    );
  }
}
