import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/material.dart';
import 'package:flutter_animate/flutter_animate.dart';

import '../../core/format.dart';
import '../../core/theme.dart';
import '../../widgets/anim.dart';
import '../../widgets/common.dart';
import '../../widgets/demo_login.dart';
import '../../widgets/inputs.dart';
import 'storefront_data.dart';

/// Online-store customer accounts.
///
/// Store customers sign in on a separate Firebase app instance (`booqora-store`), so their
/// session never mixes with a staff session on the same site (staff can test their own store
/// while logged in to the platform). The `storeAccount` Cloud Function links the login to the
/// workspace's customer record and returns only that customer's own orders.
class StoreAccount extends ChangeNotifier {
  StoreAccount._();
  static final instance = StoreAccount._();

  static const _appName = 'booqora-store';
  FirebaseApp? _app;
  FirebaseAuth? _auth;
  bool ready = false;
  User? user;

  /// Per-store state (the same login can be a customer of several stores).
  String? _slug;
  Map<String, dynamic>? customer;
  List<Map<String, dynamic>> orders = [];
  bool needsVerification = false;
  bool busy = false;
  bool ordersLoaded = false;
  String? error;

  bool get signedIn => user != null && !(user!.isAnonymous);
  bool get emailVerified => user?.emailVerified == true;
  String get displayName => (customer?['name'] as String?)?.isNotEmpty == true ? customer!['name'] as String : (user?.displayName ?? user?.email ?? '');

  Future<FirebaseApp> app() async {
    if (_app != null) return _app!;
    try {
      _app = Firebase.app(_appName);
    } catch (_) {
      _app = await Firebase.initializeApp(name: _appName, options: Firebase.app().options);
    }
    _auth = FirebaseAuth.instanceFor(app: _app!);
    _auth!.authStateChanges().listen((u) {
      final changed = u?.uid != user?.uid;
      user = u;
      ready = true;
      if (changed) {
        customer = null;
        orders = [];
        ordersLoaded = false;
        needsVerification = false;
        if (signedIn && _slug != null) load(_slug!);
      }
      notifyListeners();
    });
    return _app!;
  }

  Future<FirebaseAuth> auth() async {
    await app();
    return _auth!;
  }

  /// Functions client that carries the store customer's login (if any).
  Future<FirebaseFunctions> functions() async => FirebaseFunctions.instanceFor(app: await app(), region: 'asia-south1');

  Future<Map<String, dynamic>> _call(Map<String, dynamic> data) async {
    try {
      final fn = await functions();
      final r = await fn.httpsCallable('storeAccount', options: HttpsCallableOptions(timeout: const Duration(seconds: 60))).call(data);
      return Map<String, dynamic>.from(r.data as Map);
    } on FirebaseFunctionsException catch (e) {
      throw Exception(e.message ?? e.code);
    }
  }

  void _apply(Map<String, dynamic> m) {
    customer = m['customer'] is Map ? Map<String, dynamic>.from(m['customer'] as Map) : null;
    needsVerification = m['needsVerification'] == true;
    if (m['orders'] is List) {
      orders = [for (final o in m['orders'] as List) if (o is Map) Map<String, dynamic>.from(o)];
      ordersLoaded = true;
    }
  }

  /// Loads the account for [slug] (and the order history).
  Future<void> load(String slug) async {
    _slug = slug;
    await app();
    if (!signedIn) {
      notifyListeners();
      return;
    }
    busy = true;
    error = null;
    notifyListeners();
    try {
      // `register` creates the customer record on first visit to this store (if the e-mail is new).
      _apply(await _call({'slug': slug, 'action': 'register', 'name': user?.displayName ?? ''}));
      if (customer != null) _apply(await _call({'slug': slug, 'action': 'orders'}));
    } catch (e, st) {
      debugPrint('Store account load failed: $e\n$st');
      error = friendlyError(e);
    }
    busy = false;
    notifyListeners();
  }

  void watch(String slug) {
    if (_slug == slug && (customer != null || busy)) return;
    load(slug);
  }

  Future<void> signIn(String slug, String email, String password) async {
    final a = await auth();
    _slug = slug;
    await a.signInWithEmailAndPassword(email: email.trim(), password: password);
  }

  Future<void> register(String slug, {required String name, required String email, required String phone, required String password, bool marketing = false}) async {
    final a = await auth();
    _slug = slug;
    final cred = await a.createUserWithEmailAndPassword(email: email.trim(), password: password);
    await cred.user?.updateDisplayName(name.trim());
    try {
      await cred.user?.sendEmailVerification();
    } catch (_) {}
    busy = true;
    notifyListeners();
    try {
      _apply(await _call({'slug': slug, 'action': 'register', 'name': name.trim(), 'phone': phone.trim(), 'marketing': marketing}));
      if (customer != null) _apply(await _call({'slug': slug, 'action': 'orders'}));
    } finally {
      busy = false;
      notifyListeners();
    }
  }

  Future<void> sendReset(String email) async => (await auth()).sendPasswordResetEmail(email: email.trim());

  Future<void> resendVerification() async => user?.sendEmailVerification();

  /// Re-checks e-mail verification (after the customer clicks the link) and reloads.
  Future<void> refreshVerification(String slug) async {
    await user?.reload();
    await user?.getIdToken(true);
    user = (await auth()).currentUser;
    await load(slug);
  }

  Future<void> updateProfile(String slug, {required String name, required String phone, Map<String, dynamic>? address}) async {
    _apply(await _call({'slug': slug, 'action': 'update', 'name': name, 'phone': phone, 'address': ?address}));
    notifyListeners();
  }

  Future<void> signOut() async {
    await (await auth()).signOut();
    customer = null;
    orders = [];
    notifyListeners();
  }
}

String _authError(Object e) {
  if (e is FirebaseAuthException) {
    return switch (e.code) {
      'invalid-credential' || 'wrong-password' || 'user-not-found' || 'invalid-login-credentials' => 'Incorrect email or password.',
      'email-already-in-use' => 'An account with this email already exists. Sign in instead.',
      'weak-password' => 'Choose a password with at least 6 characters.',
      'invalid-email' => 'Enter a valid email address.',
      'too-many-requests' => 'Too many attempts. Please wait a moment and try again.',
      _ => e.message ?? 'Something went wrong. Please try again.',
    };
  }
  return friendlyError(e);
}

// ---------------------------------------------------------------------------
// Account page: sign in / create account, or profile + My orders.
// ---------------------------------------------------------------------------

class StoreAccountView extends StatefulWidget {
  final StoreData data;
  final VoidCallback onShop;
  const StoreAccountView({super.key, required this.data, required this.onShop});

  @override
  State<StoreAccountView> createState() => _StoreAccountViewState();
}

class _StoreAccountViewState extends State<StoreAccountView> {
  final acc = StoreAccount.instance;

  @override
  void initState() {
    super.initState();
    acc.app().then((_) => acc.watch(widget.data.slug));
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: acc,
      builder: (context, _) {
        final w = MediaQuery.sizeOf(context).width;
        Widget child;
        if (!acc.ready) {
          child = const Padding(padding: EdgeInsets.all(60), child: Center(child: CircularProgressIndicator()));
        } else if (!acc.signedIn) {
          child = _AuthCard(data: widget.data);
        } else {
          child = _AccountHome(data: widget.data, onShop: widget.onShop);
        }
        return Padding(
          padding: EdgeInsets.symmetric(horizontal: w < 600 ? 12 : 24, vertical: 36),
          child: Center(child: ConstrainedBox(constraints: BoxConstraints(maxWidth: acc.signedIn ? 900 : 460), child: child)),
        );
      },
    );
  }
}

class _AuthCard extends StatefulWidget {
  final StoreData data;
  const _AuthCard({required this.data});

  @override
  State<_AuthCard> createState() => _AuthCardState();
}

class _AuthCardState extends State<_AuthCard> {
  final _form = GlobalKey<FormState>();
  final _name = TextEditingController();
  final _email = TextEditingController();
  final _phone = TextEditingController();
  final _pw = TextEditingController();
  bool _register = false;
  bool _marketing = false;
  bool _busy = false;
  bool _showPw = false;
  String? _error;
  String? _info;

  @override
  void dispose() {
    for (final c in [_name, _email, _phone, _pw]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _submit() async {
    if (!_form.currentState!.validate()) return;
    setState(() {
      _busy = true;
      _error = null;
      _info = null;
    });
    try {
      final acc = StoreAccount.instance;
      if (_register) {
        await acc.register(widget.data.slug,
            name: _name.text, email: _email.text, phone: _phone.text, password: _pw.text, marketing: _marketing);
      } else {
        await acc.signIn(widget.data.slug, _email.text, _pw.text);
      }
    } catch (e) {
      if (mounted) setState(() => _error = _authError(e));
    }
    if (mounted) setState(() => _busy = false);
  }

  Future<void> _forgot() async {
    final email = _email.text.trim();
    if (!RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(email)) {
      setState(() => _error = 'Enter your email address above, then tap “Forgot password?” again.');
      return;
    }
    try {
      await StoreAccount.instance.sendReset(email);
      setState(() {
        _error = null;
        _info = 'If an account exists for $email, we\'ve sent a link to reset the password.';
      });
    } catch (e) {
      setState(() => _error = _authError(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    final d = widget.data;
    String? emailV(String? v) {
      final s = (v ?? '').trim();
      if (s.isEmpty) return 'Is a required field';
      if (!RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(s)) return 'Enter a valid email address';
      return null;
    }

    return AppCard(
      padding: const EdgeInsets.all(28),
      child: Form(
        key: _form,
        child: AutofillGroup(
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Container(
              width: 56,
              height: 56,
              alignment: Alignment.center,
              decoration: BoxDecoration(color: d.brand.withValues(alpha: 0.1), shape: BoxShape.circle),
              child: Icon(_register ? Icons.person_add_alt_1_outlined : Icons.lock_outline, color: d.brand),
            ),
            const SizedBox(height: 16),
            Text(_register ? 'Create your account' : 'Sign in', textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w800)),
            const SizedBox(height: 6),
            Text(
              _register ? 'Book faster and see all your bookings with ${d.name}.' : 'Welcome back to ${d.name}.',
              textAlign: TextAlign.center,
              style: const TextStyle(color: AppColors.inkSoft),
            ),
            const SizedBox(height: 22),
            if (_register) ...[
              Field(label: 'Full name', controller: _name, required: true, autofillHints: const [AutofillHints.name]),
              const SizedBox(height: 14),
            ],
            Field(label: 'Email', controller: _email, required: true, validator: emailV, keyboardType: TextInputType.emailAddress, autofillHints: const [AutofillHints.email]),
            const SizedBox(height: 14),
            if (_register) ...[
              Field(label: 'Phone', controller: _phone, keyboardType: TextInputType.phone, autofillHints: const [AutofillHints.telephoneNumber]),
              const SizedBox(height: 14),
            ],
            Field(
              label: 'Password',
              controller: _pw,
              required: true,
              obscure: !_showPw,
              validator: (v) => (v ?? '').length < 6 ? 'At least 6 characters' : null,
              onSubmitted: (_) => _submit(),
              autofillHints: [_register ? AutofillHints.newPassword : AutofillHints.password],
              suffix: IconButton(
                icon: Icon(_showPw ? Icons.visibility_off_outlined : Icons.visibility_outlined, size: 20),
                onPressed: () => setState(() => _showPw = !_showPw),
              ),
            ),
            if (_register) ...[
              const SizedBox(height: 10),
              CheckTile(value: _marketing, title: 'Send me offers and news', onChanged: (v) => setState(() => _marketing = v)),
            ] else
              Align(alignment: Alignment.centerRight, child: TextButton(onPressed: _forgot, child: const Text('Forgot password?'))),
            if (_error != null) ...[
              const SizedBox(height: 10),
              InfoBanner(_error!, tone: Tone.danger, icon: Icons.error_outline).animate().shakeX(hz: 4, amount: 3, duration: 350.ms),
            ],
            if (_info != null) ...[
              const SizedBox(height: 10),
              InfoBanner(_info!, tone: Tone.success, icon: Icons.mark_email_read_outlined),
            ],
            const SizedBox(height: 18),
            FilledButton(
              onPressed: _busy ? null : _submit,
              child: _busy
                  ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                  : Text(_register ? 'Create account' : 'Sign in'),
            ),
            const SizedBox(height: 12),
            Row(mainAxisAlignment: MainAxisAlignment.center, children: [
              Text(_register ? 'Already have an account?' : 'New here?', style: const TextStyle(color: AppColors.muted)),
              TextButton(
                onPressed: () => setState(() {
                  _register = !_register;
                  _error = null;
                  _info = null;
                }),
                child: Text(_register ? 'Sign in' : 'Create an account'),
              ),
            ]),
            if (!_register && DemoAccounts.demoStores.contains(widget.data.slug)) ...[
              const SizedBox(height: 8),
              DemoLoginCard(
                title: 'Demo customer',
                email: DemoAccounts.customerEmail,
                password: DemoAccounts.customerPassword,
                onFill: () => setState(() {
                  _email.text = DemoAccounts.customerEmail;
                  _pw.text = DemoAccounts.customerPassword;
                  _error = null;
                  _info = null;
                }),
              ),
            ],
          ]),
        ),
      ),
    ).enter(0);
  }
}

class _AccountHome extends StatelessWidget {
  final StoreData data;
  final VoidCallback onShop;
  const _AccountHome({required this.data, required this.onShop});

  @override
  Widget build(BuildContext context) {
    final acc = StoreAccount.instance;
    final brand = data.brand;
    final c = acc.customer;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Row(children: [
        CircleAvatar(
          radius: 26,
          backgroundColor: brand.withValues(alpha: 0.12),
          child: Text(acc.displayName.isEmpty ? '?' : acc.displayName[0].toUpperCase(), style: TextStyle(color: brand, fontWeight: FontWeight.w800, fontSize: 20)),
        ),
        const SizedBox(width: 14),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('Hi ${acc.displayName.split(' ').first}', style: Theme.of(context).textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w800)),
            Text(acc.user?.email ?? '', style: const TextStyle(color: AppColors.muted)),
          ]),
        ),
        OutlinedButton.icon(onPressed: acc.signOut, icon: const Icon(Icons.logout, size: 18), label: const Text('Sign out')),
      ]).enter(0),
      const SizedBox(height: 20),
      if (!acc.emailVerified)
        Padding(
          padding: const EdgeInsets.only(bottom: 16),
          child: _VerifyBanner(data: data, linked: !acc.needsVerification),
        ).enter(1),
      if (acc.error != null) Padding(padding: const EdgeInsets.only(bottom: 16), child: InfoBanner(acc.error!, tone: Tone.danger)),
      if (c != null) _ProfileCard(data: data).enter(2),
      const SizedBox(height: 22),
      Row(children: [
        Text('My orders', style: Theme.of(context).textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w800)),
        const Spacer(),
        IconButton(tooltip: 'Refresh', onPressed: acc.busy ? null : () => acc.load(data.slug), icon: const Icon(Icons.refresh)),
      ]).enter(3),
      const SizedBox(height: 8),
      if (acc.busy && !acc.ordersLoaded)
        const Padding(padding: EdgeInsets.all(40), child: Center(child: CircularProgressIndicator()))
      else if (acc.needsVerification)
        const EmptyState(
          icon: Icons.mark_email_unread_outlined,
          title: 'Verify your email to see your bookings',
          message: 'We found earlier bookings with this email. Confirm it\'s yours using the link we sent, then tap “I\'ve verified”.',
          compact: true,
        )
      else if (acc.orders.isEmpty)
        EmptyState(
          icon: Icons.receipt_long_outlined,
          title: 'No bookings yet',
          message: 'Your bookings with ${data.name} will appear here.',
          actionLabel: 'Browse products',
          onAction: onShop,
          compact: true,
        )
      else
        for (var i = 0; i < acc.orders.length; i++) _OrderCard(data: data, order: acc.orders[i]).enter(4 + i),
    ]);
  }
}

class _VerifyBanner extends StatefulWidget {
  final StoreData data;
  final bool linked;
  const _VerifyBanner({required this.data, required this.linked});

  @override
  State<_VerifyBanner> createState() => _VerifyBannerState();
}

class _VerifyBannerState extends State<_VerifyBanner> {
  String? _msg;
  bool _busy = false;

  @override
  Widget build(BuildContext context) {
    final acc = StoreAccount.instance;
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(color: AppColors.warningSoft, borderRadius: BorderRadius.circular(12)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        const Row(children: [
          Icon(Icons.mark_email_unread_outlined, color: AppColors.warning),
          SizedBox(width: 10),
          Expanded(child: Text('Please verify your email address', style: TextStyle(fontWeight: FontWeight.w700))),
        ]),
        const SizedBox(height: 6),
        Text(
          'We sent a verification link to ${acc.user?.email}. ${widget.linked ? 'Verifying keeps your account secure.' : 'Verify it to link your earlier bookings to this account.'}',
          style: const TextStyle(color: AppColors.inkSoft, height: 1.4),
        ),
        if (_msg != null) Padding(padding: const EdgeInsets.only(top: 6), child: Text(_msg!, style: const TextStyle(fontWeight: FontWeight.w600))),
        const SizedBox(height: 10),
        Wrap(spacing: 8, runSpacing: 8, children: [
          FilledButton(
            onPressed: _busy
                ? null
                : () async {
                    setState(() => _busy = true);
                    await acc.refreshVerification(widget.data.slug);
                    if (mounted) {
                      setState(() {
                        _busy = false;
                        _msg = acc.emailVerified ? null : 'Not verified yet — open the link in the email first.';
                      });
                    }
                  },
            child: const Text('I\'ve verified'),
          ),
          OutlinedButton(
            onPressed: () async {
              try {
                await acc.resendVerification();
                setState(() => _msg = 'Verification email sent again.');
              } catch (e) {
                setState(() => _msg = _authError(e));
              }
            },
            child: const Text('Resend email'),
          ),
        ]),
      ]),
    );
  }
}

class _ProfileCard extends StatefulWidget {
  final StoreData data;
  const _ProfileCard({required this.data});

  @override
  State<_ProfileCard> createState() => _ProfileCardState();
}

class _ProfileCardState extends State<_ProfileCard> {
  bool _edit = false;
  bool _busy = false;
  late final _name = TextEditingController();
  late final _phone = TextEditingController();
  late final _line1 = TextEditingController();
  late final _city = TextEditingController();
  late final _zip = TextEditingController();

  @override
  void dispose() {
    for (final c in [_name, _phone, _line1, _city, _zip]) {
      c.dispose();
    }
    super.dispose();
  }

  void _start() {
    final c = StoreAccount.instance.customer ?? {};
    final a = c['address'] is Map ? Map<String, dynamic>.from(c['address'] as Map) : <String, dynamic>{};
    _name.text = '${c['name'] ?? ''}';
    _phone.text = '${c['phone'] ?? ''}';
    _line1.text = '${a['line1'] ?? ''}';
    _city.text = '${a['city'] ?? ''}';
    _zip.text = '${a['zip'] ?? ''}';
    setState(() => _edit = true);
  }

  Future<void> _save() async {
    setState(() => _busy = true);
    try {
      await StoreAccount.instance.updateProfile(widget.data.slug,
          name: _name.text, phone: _phone.text, address: {'line1': _line1.text, 'city': _city.text, 'zip': _zip.text});
      if (mounted) setState(() => _edit = false);
    } catch (e) {
      if (mounted) toast(context, friendlyError(e), error: true);
    }
    if (mounted) setState(() => _busy = false);
  }

  @override
  Widget build(BuildContext context) {
    final c = StoreAccount.instance.customer ?? {};
    final a = c['address'] is Map ? Map<String, dynamic>.from(c['address'] as Map) : null;
    return AppCard(
      padding: const EdgeInsets.all(20),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(children: [
          Text('My details', style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w800)),
          const Spacer(),
          if (!_edit) TextButton.icon(onPressed: _start, icon: const Icon(Icons.edit_outlined, size: 18), label: const Text('Edit')),
        ]),
        const SizedBox(height: 8),
        if (!_edit) ...[
          KV('Name', '${c['name'] ?? ''}'),
          KV('Email', '${c['email'] ?? ''}'),
          KV('Phone', '${c['phone'] ?? ''}'.isEmpty ? '—' : '${c['phone']}'),
          KV('Address', a == null ? '—' : [a['line1'], a['city'], a['zip']].where((x) => '${x ?? ''}'.isNotEmpty).join(', ')),
        ] else ...[
          FieldGrid(children: [
            Field(label: 'Full name', controller: _name, required: true),
            Field(label: 'Phone', controller: _phone, keyboardType: TextInputType.phone),
          ]),
          const SizedBox(height: 12),
          Field(label: 'Address', controller: _line1),
          const SizedBox(height: 12),
          FieldGrid(children: [Field(label: 'City', controller: _city), Field(label: 'Postal code', controller: _zip)]),
          const SizedBox(height: 14),
          Row(mainAxisAlignment: MainAxisAlignment.end, children: [
            TextButton(onPressed: _busy ? null : () => setState(() => _edit = false), child: const Text('Cancel')),
            const SizedBox(width: 8),
            FilledButton(onPressed: _busy ? null : _save, child: const Text('Save')),
          ]),
        ],
      ]),
    );
  }
}

class _OrderCard extends StatefulWidget {
  final StoreData data;
  final Map<String, dynamic> order;
  const _OrderCard({required this.data, required this.order});

  @override
  State<_OrderCard> createState() => _OrderCardState();
}

class _OrderCardState extends State<_OrderCard> {
  bool _open = false;

  static const _statusLabel = {
    'draft': 'Requested',
    'reserved': 'Confirmed',
    'started': 'Picked up',
    'returned': 'Returned',
    'archived': 'Completed',
    'canceled': 'Cancelled',
  };

  @override
  Widget build(BuildContext context) {
    final o = widget.order;
    final d = widget.data;
    DateTime? dt(String k) => o[k] == null ? null : DateTime.tryParse('${o[k]}')?.toLocal();
    final lines = [for (final l in (o['lines'] as List? ?? const [])) if (l is Map) Map<String, dynamic>.from(l)];
    final status = '${o['status']}';
    final due = (o['due'] as num?) ?? 0;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: AppCard(
        padding: EdgeInsets.zero,
        onTap: () => setState(() => _open = !_open),
        child: Padding(
          padding: const EdgeInsets.all(18),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Row(children: [
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(o['number'] == null ? 'Booking request' : 'Order #${o['number']}', style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
                  const SizedBox(height: 2),
                  Text('${Fmt.dateTime(dt('startsAt'))}  →  ${Fmt.dateTime(dt('stopsAt'))}', style: const TextStyle(color: AppColors.muted, fontSize: 13)),
                ]),
              ),
              StatusPill(status, label: _statusLabel[status] ?? Fmt.label(status)),
              const SizedBox(width: 12),
              Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
                Text(d.money((o['total'] as num?) ?? 0), style: const TextStyle(fontWeight: FontWeight.w800)),
                Text(due > 0.005 ? '${d.money(due)} due' : 'Paid', style: TextStyle(color: due > 0.005 ? AppColors.warning : AppColors.success, fontSize: 12.5, fontWeight: FontWeight.w600)),
              ]),
              Icon(_open ? Icons.expand_less : Icons.expand_more, color: AppColors.muted),
            ]),
            AnimatedSize(
              duration: const Duration(milliseconds: 220),
              child: !_open
                  ? const SizedBox(width: double.infinity)
                  : Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                      const Padding(padding: EdgeInsets.symmetric(vertical: 12), child: Divider(height: 1)),
                      for (final l in lines)
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 3),
                          child: Row(children: [
                            Text('${l['qty']} × ', style: const TextStyle(color: AppColors.muted)),
                            Expanded(child: Text('${l['name']}')),
                            Text(d.money((l['total'] as num?) ?? 0)),
                          ]),
                        ),
                      const Padding(padding: EdgeInsets.symmetric(vertical: 8), child: Divider(height: 1)),
                      KV('Subtotal', d.money((o['subtotal'] as num?) ?? 0)),
                      if (((o['discountTotal'] as num?) ?? 0) > 0)
                        KV('${o['couponCode'] ?? ''}'.isEmpty ? 'Discount' : 'Discount (${o['couponCode']})', '−${d.money(o['discountTotal'] as num)}',
                            color: AppColors.success),
                      if (((o['taxTotal'] as num?) ?? 0) > 0) KV('Tax', d.money(o['taxTotal'] as num)),
                      KV('Total', d.money((o['total'] as num?) ?? 0), bold: true),
                      KV('Paid', d.money((o['paid'] as num?) ?? 0)),
                      if (((o['deposit'] as num?) ?? 0) > 0) KV('Security deposit (refundable)', d.money(o['deposit'] as num)),
                      KV('Fulfilment', o['fulfillment'] == 'delivery' ? 'Delivery' : 'Pickup'),
                      if ('${o['note'] ?? ''}'.isNotEmpty) KV('Your note', '${o['note']}'),
                    ]),
            ),
          ]),
        ),
      ),
    );
  }
}

/// Account button for the store header: “Sign in”, or the customer's initial with a menu.
class StoreAccountButton extends StatelessWidget {
  final StoreData data;
  final VoidCallback onOpen;
  const StoreAccountButton({super.key, required this.data, required this.onOpen});

  @override
  Widget build(BuildContext context) {
    final acc = StoreAccount.instance;
    acc.app();
    return ListenableBuilder(
      listenable: acc,
      builder: (context, _) {
        if (!acc.signedIn) {
          return TextButton.icon(onPressed: onOpen, icon: const Icon(Icons.person_outline, size: 20), label: const Text('Sign in'));
        }
        final name = acc.displayName;
        return PopupMenuButton<String>(
          tooltip: 'My account',
          position: PopupMenuPosition.under,
          onSelected: (v) => v == 'out' ? acc.signOut() : onOpen(),
          itemBuilder: (_) => [
            PopupMenuItem(enabled: false, child: Text(acc.user?.email ?? '', style: const TextStyle(fontSize: 12.5))),
            const PopupMenuItem(value: 'orders', child: ListTile(dense: true, leading: Icon(Icons.receipt_long_outlined), title: Text('My orders'))),
            const PopupMenuItem(value: 'out', child: ListTile(dense: true, leading: Icon(Icons.logout), title: Text('Sign out'))),
          ],
          child: CircleAvatar(
            radius: 18,
            backgroundColor: data.brand.withValues(alpha: 0.12),
            child: Text(name.isEmpty ? '?' : name[0].toUpperCase(), style: TextStyle(color: data.brand, fontWeight: FontWeight.w800)),
          ),
        );
      },
    );
  }
}
