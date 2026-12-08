import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../core/theme.dart';
import '../../data/db.dart';
import '../../data/payments.dart';
import '../../data/session.dart';
import '../../widgets/anim.dart';
import '../../widgets/common.dart';
import '../../widgets/inputs.dart';
import '../../widgets/mobile.dart';
import 'settings_kit.dart';

class _KeyField {
  final String key;
  final String label;
  final String hint;
  final bool secret;
  const _KeyField(this.key, this.label, this.hint, {this.secret = false});
}

class _Provider {
  final String key;
  final String name;
  final String description;
  final IconData icon;
  final Color color;
  final String fees;
  final String where;
  final List<_KeyField> fields;
  const _Provider(this.key, this.name, this.description, this.icon, this.color, this.fees, this.where, this.fields);
}

const _providers = [
  _Provider('razorpay', 'Razorpay', 'Accept UPI, cards, netbanking and wallets across India.', Icons.bolt, Color(0xFF0C2451),
      'Razorpay processing fees apply', 'Razorpay Dashboard → Account & Settings → API keys', [
    _KeyField('keyId', 'Key ID', 'rzp_live_…'),
    _KeyField('keySecret', 'Key Secret', '••••••••', secret: true),
  ]),
  _Provider('stripe', 'Stripe', 'Accept cards, Apple Pay and Google Pay in your online store and on payment links.', Icons.credit_card,
      Color(0xFF635BFF), 'Stripe processing fees apply', 'Stripe Dashboard → Developers → API keys', [
    _KeyField('secretKey', 'Secret key (or restricted key)', 'sk_live_… or rk_live_…', secret: true),
  ]),
  _Provider('paypal', 'PayPal', 'Let customers pay with their PayPal balance, Pay Later or cards via PayPal checkout.',
      Icons.account_balance_wallet_outlined, Color(0xFF003087), 'PayPal processing fees apply',
      'PayPal Developer Dashboard → Apps & Credentials', [
    _KeyField('clientId', 'Client ID', 'AY3x…'),
    _KeyField('clientSecret', 'Secret', 'EL9x…', secret: true),
  ]),
];

class PaymentsSettings extends StatefulWidget {
  const PaymentsSettings({super.key});

  @override
  State<PaymentsSettings> createState() => _PaymentsSettingsState();
}

class _PaymentsSettingsState extends SettingsState<PaymentsSettings> {
  @override
  String get section => 'payments';

  @override
  Future<void> persist() async {
    await super.persist();
    await Session.instance.markOnboarding('payments');
  }

  /// Live provider status from the server (uses this store's own saved keys).
  late Future<PayConfig> _cfg = Payments.config(workspaceId: Db.wid);

  /// This store's connected accounts, masked (owner/admin only).
  late Future<Map<String, Map<String, dynamic>>>? _accounts =
      Session.instance.isAdmin ? Payments.account(workspaceId: Db.wid) : null;

  void _refresh() {
    HapticFeedback.selectionClick();
    setState(() {
      _cfg = Payments.config(workspaceId: Db.wid);
      if (Session.instance.isAdmin) _accounts = Payments.account(workspaceId: Db.wid);
    });
  }

  Future<void> _connect(_Provider p, Map<String, dynamic>? current) async {
    final ctrls = {for (final f in p.fields) f.key: TextEditingController()};
    var env = (current?['env'] ?? 'sandbox').toString();
    final ok = await sheetForm(
      context: context,
      title: current?['connected'] == true ? 'Update ${p.name} keys' : 'Connect your ${p.name} account',
      saveLabel: 'Test and save',
      saveIcon: Icons.verified_rounded,
      body: (c, setS) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
        InfoBanner(
          'Use the keys of YOUR OWN ${p.name} account. Customer payments go directly to that account. '
          'Find them in ${p.where}. Test keys take test payments only.',
          tone: Tone.brand,
          icon: Icons.info_outline,
        ),
        const SizedBox(height: 12),
        for (final f in p.fields) ...[
          Field(label: f.label, controller: ctrls[f.key], hint: f.hint, required: true, obscure: f.secret),
          const SizedBox(height: 12),
        ],
        if (p.key == 'paypal') ...[
          const FieldLabel('Environment'),
          RadioCards<String>(
            value: env,
            options: const [
              ('sandbox', 'Sandbox', 'Test payments with PayPal sandbox accounts.'),
              ('live', 'Live', 'Real payments into your PayPal business account.'),
            ],
            onChanged: (x) {
              HapticFeedback.selectionClick();
              setS(() => env = x);
            },
          ),
        ],
        const Text('The keys are checked with the provider, then stored on the server only. They are never shown again or stored on this device.',
            style: TextStyle(color: AppColors.muted, fontSize: 12, height: 1.4)),
      ]),
      onSave: () async {
        await Payments.account(
          workspaceId: Db.wid,
          action: 'save',
          provider: p.key,
          keys: {for (final e in ctrls.entries) e.key: e.value.text.trim(), if (p.key == 'paypal') 'env': env},
        );
        await Session.instance.markOnboarding('payments');
      },
    );
    for (final c in ctrls.values) {
      c.dispose();
    }
    if (ok && mounted) {
      HapticFeedback.mediumImpact();
      toast(context, '${p.name} account connected');
      _refresh();
    }
  }

  Future<void> _disconnect(_Provider p) async {
    final ok = await confirmDialog(context,
        title: 'Disconnect ${p.name}?',
        message: 'Customers will no longer be able to pay with ${p.name}. The saved keys are deleted from the server.',
        confirmLabel: 'Disconnect',
        danger: true);
    if (!ok) return;
    try {
      await Payments.account(workspaceId: Db.wid, action: 'remove', provider: p.key);
      if (mounted) {
        toast(context, '${p.name} disconnected');
        _refresh();
      }
    } catch (e) {
      if (mounted) toast(context, friendlyError(e), error: true);
    }
  }

  Map<String, dynamic> _p(String key) => v[key] is Map ? Map<String, dynamic>.from(v[key] as Map) : <String, dynamic>{};

  Future<void> _setEnabled(_Provider p, bool on) async {
    HapticFeedback.lightImpact();
    final prev = v[p.key];
    final data = {..._p(p.key), 'enabled': on};
    setState(() => v[p.key] = data);
    try {
      await Session.instance.saveSettings('payments', {p.key: data});
      if (on) await Session.instance.markOnboarding('payments');
      if (mounted) toast(context, on ? '${p.name} is now offered to customers' : '${p.name} turned off');
    } catch (e) {
      if (mounted) {
        setState(() => v[p.key] = prev);
        toast(context, friendlyError(e), error: true);
      }
    }
  }

  Widget _providerCard(_Provider p, PayConfig? cfg, Object? error, Map<String, dynamic>? acct) {
    final admin = Session.instance.isAdmin;
    final s = cfg?.providers[p.key];
    final enabled = _p(p.key)['enabled'] != false;
    final (String pill, String label) = cfg == null
        ? (error != null ? ('failed', 'Status unavailable') : ('scheduled', 'Checking…'))
        : !(s?.configured ?? false)
            ? ('inactive', 'Not connected')
            : !enabled
                ? ('inactive', 'Turned off')
                : (s!.available ? ('active', s.mode == 'test' ? 'Connected · Test mode' : 'Connected · Live') : ('needs_attention', 'Needs attention'));
    final configured = s?.configured ?? false;
    return Container(
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: configured && enabled ? p.color.withValues(alpha: 0.35) : AppColors.border),
        boxShadow: const [BoxShadow(color: Color(0x0A1C0938), blurRadius: 14, offset: Offset(0, 6))],
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Container(
          padding: const EdgeInsets.fromLTRB(16, 16, 12, 14),
          decoration: BoxDecoration(
            gradient: LinearGradient(colors: [p.color.withValues(alpha: 0.10), p.color.withValues(alpha: 0.02)]),
          ),
          child: Row(children: [
            IconBubble(p.icon, color: p.color, size: 46, solid: true),
            const SizedBox(width: 12),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(p.name, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 17)),
                const SizedBox(height: 4),
                AnimatedSwitcher(
                  duration: const Duration(milliseconds: 250),
                  child: StatusPill(pill, key: ValueKey(label), label: label),
                ),
              ]),
            ),
            if (cfg == null && error == null) const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)),
          ]),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 6),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Text(p.description, style: const TextStyle(color: AppColors.inkSoft, height: 1.45, fontSize: 13.5)),
            const SizedBox(height: 4),
            Text(p.fees, style: const TextStyle(color: AppColors.muted, fontSize: 12)),
            if (s != null && configured) ...[
              const SizedBox(height: 12),
              SoftBox(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  if (acct?['hint'] != null) _kv('Account', acct!['hint'].toString()),
                  _kv('Mode', s.mode == 'test' ? 'Test (no real money)' : 'Live'),
                  _kv('Currency', s.currency.isEmpty ? '—' : s.currency),
                  _kv('Payments go to', 'Your own ${p.name} account'),
                ]),
              ),
            ],
            if (s?.reason != null && configured && enabled) ...[
              const SizedBox(height: 10),
              Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                const Icon(Icons.warning_amber_rounded, size: 16, color: AppColors.warning),
                const SizedBox(width: 6),
                Expanded(child: Text(s!.reason!, style: const TextStyle(color: AppColors.warning, fontSize: 12.5))),
              ]),
            ],
            if (!configured && cfg != null && !admin) ...[
              const SizedBox(height: 10),
              const Text('Ask the workspace owner or an admin to connect this account.',
                  style: TextStyle(color: AppColors.muted, fontSize: 12.5, height: 1.4)),
            ],
            if (admin) ...[
              const SizedBox(height: 12),
              Wrap(spacing: 8, runSpacing: 8, children: [
                configured
                    ? OutlinedButton.icon(
                        onPressed: () => _connect(p, acct), icon: const Icon(Icons.key_outlined, size: 18), label: const Text('Update keys'))
                    : FilledButton.icon(
                        onPressed: () => _connect(p, acct), icon: const Icon(Icons.link, size: 18), label: const Text('Connect account')),
                if (configured)
                  TextButton(
                    onPressed: () => _disconnect(p),
                    style: TextButton.styleFrom(foregroundColor: AppColors.danger),
                    child: const Text('Disconnect'),
                  ),
              ]),
            ],
            if (error != null) ...[
              const SizedBox(height: 10),
              Text(friendlyError(error), style: const TextStyle(color: AppColors.danger, fontSize: 12.5)),
            ],
            const Divider(height: 22),
            Row(children: [
              const Expanded(child: Text('Offer to customers', style: TextStyle(fontWeight: FontWeight.w600))),
              Switch(value: enabled, onChanged: configured && admin ? (x) => _setEnabled(p, x) : null),
            ]),
          ]),
        ),
      ]),
    );
  }

  Widget _kv(String k, String val) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Row(children: [
          Text(k, style: const TextStyle(color: AppColors.muted, fontSize: 12.5)),
          const SizedBox(width: 8),
          Expanded(
            child: Text(val,
                textAlign: TextAlign.right, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600)),
          ),
        ]),
      );

  Widget _manual(String key, String title, String subtitle, IconData icon, String instrLabel, String hint) {
    final on = val<bool>('${key}Enabled', false);
    return AnimatedContainer(
      duration: const Duration(milliseconds: 220),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: on ? AppColors.primary.withValues(alpha: 0.4) : AppColors.border),
        color: on ? AppColors.primarySoft.withValues(alpha: 0.4) : Colors.white,
      ),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          IconBubble(icon, size: 38),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(title, style: const TextStyle(fontWeight: FontWeight.w700)),
              Text(subtitle, style: const TextStyle(color: AppColors.muted, fontSize: 12.5)),
            ]),
          ),
          Switch(
            value: on,
            onChanged: (x) {
              HapticFeedback.selectionClick();
              put('${key}Enabled', x);
            },
          ),
        ]),
        AnimatedSize(
          duration: const Duration(milliseconds: 220),
          curve: Curves.easeOutCubic,
          child: on
              ? Padding(
                  padding: const EdgeInsets.only(top: 12),
                  child: Field(label: instrLabel, controller: text('${key}Instructions'), maxLines: 3, hint: hint),
                )
              : const SizedBox(width: double.infinity),
        ),
      ]),
    );
  }

  @override
  Widget build(BuildContext context) {
    return view(
      title: 'Payments',
      subtitle: 'Connect your own online payment accounts and set up the manual payment methods you accept.',
      actions: [IconButton(tooltip: 'Refresh status', onPressed: _refresh, icon: const Icon(Icons.refresh_rounded))],
      children: [
        const InfoBanner(
          'Connect your own Razorpay, Stripe or PayPal account. Online payments from your customers go directly into '
          'your own provider account, not to the platform. Secret keys are stored on the server only and never on this device.',
          tone: Tone.brand,
          icon: Icons.verified_user_outlined,
        ),
        const SizedBox(height: 4),
        FutureBuilder<Map<String, Map<String, dynamic>>>(
          future: _accounts,
          builder: (context, acc) => FutureBuilder<PayConfig>(
            future: _cfg,
            builder: (context, snap) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              const SectionLabel('Online providers'),
              for (var i = 0; i < _providers.length; i++)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: _providerCard(_providers[i], snap.data, snap.error ?? acc.error, acc.data?[_providers[i].key]).enter(i + 1),
                ),
            ]),
          ),
        ),
        SGroup(
          title: 'Manual payments',
          description: 'Methods you record yourself. Instructions are printed on invoices and shown in order confirmations.',
          children: [
            _manual('cash', 'Cash', 'Paid in person at pickup or delivery.', Icons.payments_outlined, 'Instructions',
                'e.g. Please pay the full amount in cash at pickup.'),
            _manual('bank', 'Bank transfer', 'Customer transfers to your bank account.', Icons.account_balance_outlined,
                'Bank details and instructions', 'Account name, number, IFSC / IBAN, reference to use'),
            _manual('upi', 'UPI', 'Customer pays to your UPI ID or QR code.', Icons.qr_code_2, 'UPI ID and instructions',
                'e.g. Pay to yourshop@okhdfcbank and mention the order number'),
          ],
        ),
      ],
    );
  }
}
