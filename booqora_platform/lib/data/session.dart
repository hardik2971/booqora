import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';

import 'billing.dart';
import 'db.dart';
import 'schema.dart';

/// Global auth + workspace state. Listenable so the router can refresh.
class Session extends ChangeNotifier {
  Session._();
  static final Session instance = Session._();

  final _auth = FirebaseAuth.instance;
  final _fs = FirebaseFirestore.instance;

  User? user;
  Doc? profile;
  Doc? workspace;
  Doc? member;
  Doc? pendingInvite;

  /// The workspace's subscription (billing/{wid}, server-written). Null = no plan system.
  BillingState? billing;

  /// Counters behind the plan limits (usage/{wid}).
  Doc? usage;

  /// The platform owner (custom claim platformAdmin, set only from the command line).
  bool platformAdmin = false;

  /// Whether the claim check for the signed-in user has finished.
  bool claimsChecked = false;

  /// True once a verification e-mail was sent in this session.
  bool verificationSent = false;
  bool authResolved = false;
  bool loading = true;

  StreamSubscription? _authSub, _profileSub, _wsSub, _memberSub, _billingSub, _usageSub;
  String? _ensuredWid;
  String? _activeWid;

  String? get workspaceId => profile?.s('workspaceId').isNotEmpty == true ? profile!.s('workspaceId') : null;
  bool get signedIn => user != null && !(user!.isAnonymous);
  bool get emailVerified => user?.emailVerified ?? false;
  bool get hasWorkspace => workspace != null && member != null;
  String get displayName {
    final n = profile?.s('name') ?? '';
    if (n.isNotEmpty) return n;
    return user?.displayName ?? user?.email?.split('@').first ?? 'User';
  }

  String get role => member?.s('role', 'member') ?? 'member';
  bool get isOwner => role == 'owner';
  bool get isAdmin => role == 'owner' || role == 'admin';

  // ---------------- Plan ----------------
  /// False when the plan has lapsed: the rules then refuse every change in the workspace.
  bool get planActive => billing?.active ?? true;
  bool get readOnly => !planActive;

  /// Plan limit for 'members' or 'products'; -1 = unlimited.
  int limit(String key) => billing?.limits.of(key) ?? -1;
  int used(String key) => usage?.i(key, 0) ?? 0;

  /// Whether the plan includes a module: 'onlineStore' or 'onlinePayments'. No plan system = yes.
  bool feature(String key) {
    final b = billing;
    if (b == null) return true;
    return key == 'onlineStore' ? b.onlineStore : b.onlinePayments;
  }

  /// Whether one more product / team member fits the plan.
  bool canAdd(String key) {
    final l = limit(key);
    return l < 0 || used(key) < l;
  }

  /// Refreshes the platform-owner claim from a fresh ID token.
  Future<void> refreshClaims() async {
    final u = _auth.currentUser;
    if (u == null || u.isAnonymous) {
      platformAdmin = false;
      claimsChecked = true;
      return;
    }
    // Read the current token first: a forced refresh can fail (for example right after a page
    // reload) and must never hide the claim. Then refresh once to pick up a claim granted since.
    bool? v;
    for (final force in [false, true]) {
      try {
        final t = await u.getIdTokenResult(force);
        v = t.claims?['platformAdmin'] == true;
        if (v) break;
      } catch (_) {}
    }
    if (_auth.currentUser?.uid != u.uid) return; // signed out or switched meanwhile
    platformAdmin = v ?? false;
    claimsChecked = true;
    notifyListeners();
  }

  void _watchPlan(String wid) {
    _billingSub?.cancel();
    _usageSub?.cancel();
    _billingSub = _fs.collection('billing').doc(wid).snapshots().listen((b) {
      billing = b.exists ? BillingState.fromDoc(b.data() ?? {}, Doc.toDate) : null;
      notifyListeners();
    }, onError: (_) {});
    _usageSub = _fs.collection('usage').doc(wid).snapshots().listen((u) {
      usage = u.exists ? Doc.of(u) : null;
      // Workspaces created before plans existed get their counters from the server once.
      if (!u.exists && !u.metadata.isFromCache && _ensuredWid != wid) {
        _ensuredWid = wid;
        Billing.status(wid).catchError((_) => BillingInfo.of(const {}));
      }
      notifyListeners();
    }, onError: (_) {});
  }

  Map<String, dynamic> settings(String section) {
    final s = workspace?.m('settings') ?? {};
    return s[section] is Map ? Map<String, dynamic>.from(s[section] as Map) : <String, dynamic>{};
  }

  dynamic setting(String section, String key, [dynamic def]) => settings(section)[key] ?? def;

  Future<void> saveSettings(String section, Map<String, dynamic> values) async {
    await Db.workspaceRef.update({'settings.$section': {...settings(section), ...values}});
    Db.log('settings', section, 'updated', section);
  }

  Future<void> markOnboarding(String step) async {
    if (workspace?.m('onboarding')[step] == true) return;
    await Db.workspaceRef.update({'onboarding.$step': true});
  }

  void init() {
    _authSub = _auth.authStateChanges().listen(_onAuth);
  }

  Future<void> _onAuth(User? u) async {
    user = u;
    authResolved = true;
    await _profileSub?.cancel();
    await _wsSub?.cancel();
    await _memberSub?.cancel();
    await _billingSub?.cancel();
    await _usageSub?.cancel();
    _billingSub = null;
    _usageSub = null;
    profile = null;
    workspace = null;
    member = null;
    pendingInvite = null;
    billing = null;
    usage = null;
    platformAdmin = false;
    claimsChecked = false;
    _ensuredWid = null;
    verificationSent = false;
    _activeWid = null;
    _wsSub = null;
    _memberSub = null;
    if (u == null || u.isAnonymous) {
      loading = false;
      notifyListeners();
      return;
    }
    loading = true;
    notifyListeners();
    unawaited(refreshClaims());
    _profileSub = _fs.collection(C.users).doc(u.uid).snapshots().listen((s) async {
      profile = s.exists ? Doc.of(s) : null;
      final wid = workspaceId;
      if (wid != null && wid == _activeWid) {
        notifyListeners(); // profile changed but same workspace
        return;
      }
      _activeWid = wid;
      if (wid != null) {
        loading = true;
        notifyListeners();
        // Just created or joined: the snapshot arrives before the server has the membership, and
        // the rules would refuse the workspace. Wait for the write to finish first.
        if (s.metadata.hasPendingWrites) {
          try {
            await _fs.waitForPendingWrites();
          } catch (_) {}
          if (_activeWid != wid || user?.uid != u.uid) return;
        }
      }
      await _wsSub?.cancel();
      await _memberSub?.cancel();
      await _billingSub?.cancel();
      await _usageSub?.cancel();
      _wsSub = null;
      _memberSub = null;
      _billingSub = null;
      _usageSub = null;
      billing = null;
      usage = null;
      if (wid == null) {
        workspace = null;
        member = null;
        await _checkInvite();
        loading = false;
        notifyListeners();
        return;
      }
      var wsLoaded = false, memberLoaded = false;
      void settle() {
        if (wsLoaded && memberLoaded) loading = false;
        notifyListeners();
      }

      // Membership first: workspace reads are only permitted for members.
      _memberSub = _fs.collection(C.workspaces).doc(wid).collection(C.members).doc(u.uid).snapshots().listen((m) {
        member = m.exists ? Doc.of(m) : null;
        memberLoaded = true;
        if (member == null) {
          wsLoaded = true;
          workspace = null;
        }
        settle();
        if (member != null && _billingSub == null) _watchPlan(wid);
        if (member != null && _wsSub == null) {
          _wsSub = _fs.collection(C.workspaces).doc(wid).snapshots().listen((w) {
            workspace = w.exists ? Doc.of(w) : null;
            wsLoaded = true;
            settle();
          }, onError: (_) {
            workspace = null;
            wsLoaded = true;
            settle();
          });
        }
      }, onError: (_) {
        member = null;
        memberLoaded = true;
        wsLoaded = true;
        settle();
      });
    }, onError: (_) {
      loading = false;
      notifyListeners();
    });
  }

  /// Looks up the invite for the signed-in e-mail. The security rules only show it to a
  /// verified address, so an unverified user is asked to verify first (see [checkVerification]).
  Future<void> _checkInvite() async {
    pendingInvite = null;
    final email = user?.email?.toLowerCase();
    if (email == null) return;
    if (!emailVerified) {
      try {
        await _reloadUser(); // the link may have been opened since the last sign-in
      } catch (_) {}
    }
    if (!emailVerified) return;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        final s = await _fs.collection(C.invites).doc(email).get();
        pendingInvite = s.exists ? Doc.of(s) : null;
        return;
      } on FirebaseException catch (e) {
        if (e.code != 'permission-denied') return;
        // The ID token was issued before the address was verified: refresh it and try again.
        try {
          await _auth.currentUser?.getIdToken(true);
        } catch (_) {
          return;
        }
        await Future.delayed(Duration(milliseconds: 300 * (attempt + 1)));
      }
    }
  }

  /// Reloads the account and, once verified, refreshes the ID token that the security rules read.
  Future<void> _reloadUser() async {
    final uid = user?.uid;
    await _auth.currentUser?.reload();
    final fresh = _auth.currentUser;
    if (fresh == null || fresh.uid != uid) return;
    user = fresh;
    if (fresh.emailVerified) await fresh.getIdToken(true);
  }

  /// Account emails come from Booqora's own mail server in the Booqora design. If that service
  /// is unreachable, Firebase's plain email is sent instead, so nobody is ever left without one.
  /// A clear refusal (too soon again, bad address) is shown as it is.
  static Future<bool> _brandedEmail(Map<String, dynamic> data) async {
    try {
      final res = await FirebaseFunctions.instanceFor(region: 'asia-south1')
          .httpsCallable('accountEmailSend', options: HttpsCallableOptions(timeout: const Duration(seconds: 30)))
          .call(data);
      final r = res.data;
      return r is Map && r['ok'] == true;
    } on FirebaseFunctionsException catch (e) {
      if (const ['resource-exhausted', 'invalid-argument'].contains(e.code)) rethrow;
      return false;
    } catch (_) {
      return false;
    }
  }

  Future<void> sendVerification() async {
    final u = _auth.currentUser;
    if (u == null) return;
    if (!await _brandedEmail({'action': 'verify'})) await u.sendEmailVerification();
    verificationSent = true;
    notifyListeners();
  }

  /// Called after the user opened the link. Returns whether the address is verified now and
  /// loads the pending invite, if there is one.
  Future<bool> checkVerification() async {
    await _reloadUser();
    if (emailVerified) await _checkInvite();
    notifyListeners();
    return emailVerified;
  }

  // ---------------- Auth ----------------
  Future<void> signIn(String email, String password) =>
      _auth.signInWithEmailAndPassword(email: email.trim(), password: password);

  Future<void> signUp(String name, String email, String password) async {
    final cred = await _auth.createUserWithEmailAndPassword(email: email.trim(), password: password);
    await cred.user?.updateDisplayName(name);
    await _fs.collection(C.users).doc(cred.user!.uid).set({
      'name': name,
      'email': email.trim().toLowerCase(),
      'locale': 'en',
      'createdAt': FieldValue.serverTimestamp(),
    }, SetOptions(merge: true));
    try {
      await sendVerification();
    } catch (_) {
      // The account exists either way; the onboarding page offers to send the e-mail again.
    }
  }

  Future<void> resetPassword(String email) async {
    if (!await _brandedEmail({'action': 'reset', 'email': email.trim()})) await _auth.sendPasswordResetEmail(email: email.trim());
  }

  Future<void> signOut() => _auth.signOut();

  Future<void> updateProfile(Map<String, dynamic> data) async {
    await _fs.collection(C.users).doc(user!.uid).set(data, SetOptions(merge: true));
    if (data['name'] != null) await user!.updateDisplayName(data['name'] as String);
    if (workspaceId != null && data['name'] != null) {
      await _fs.collection(C.workspaces).doc(workspaceId).collection(C.members).doc(user!.uid).update({'name': data['name']});
    }
  }

  // ---------------- Workspace ----------------
  static String slugify(String s) {
    final v = s.toLowerCase().replaceAll(RegExp(r'[^a-z0-9]+'), '-').replaceAll(RegExp(r'^-+|-+$'), '');
    return v.isEmpty ? 'store' : v;
  }

  Future<String> _uniqueSlug(String base) async {
    var slug = slugify(base);
    for (var i = 0; i < 20; i++) {
      final candidate = i == 0 ? slug : '$slug-$i';
      final s = await _fs.collection(C.publicStores).doc(candidate).get();
      if (!s.exists) return candidate;
    }
    return '$slug-${DateTime.now().millisecondsSinceEpoch % 100000}';
  }

  /// Creates a new workspace with sensible defaults and makes the user its owner.
  Future<void> createWorkspace({
    required String companyName,
    required String industry,
    String currency = 'INR',
    String currencySymbol = '₹',
    String country = 'India',
    String timezone = 'Asia/Kolkata',
  }) async {
    final u = user!;
    final ws = _fs.collection(C.workspaces).doc();
    final slug = await _uniqueSlug(companyName);
    final now = FieldValue.serverTimestamp();
    final batch = _fs.batch();
    batch.set(ws, {
      'name': companyName,
      'slug': slug,
      'industry': industry,
      'ownerId': u.uid,
      'counters': {'order': 0, 'customer': 0, 'invoice': 0, 'quote': 0, 'contract': 0, 'packing': 0},
      'onboarding': <String, bool>{},
      'createdAt': now,
      'settings': {
        'general': {
          'companyName': companyName,
          'email': u.email ?? '',
          'country': country,
          'timezone': timezone,
          'dateFormat': 'dd-MM-yyyy',
          'weekStart': 'monday',
          'use12h': false,
          'unitSystem': 'metric',
          'weightUnit': 'kg',
        },
        'pricing': {
          'enabled': true,
          'currency': currency,
          'symbol': currencySymbol,
          'position': 'before',
          'depositMode': 'product',
          'depositValue': 100,
        },
        'taxes': {'pricesIncludeTax': false},
        'rentalPeriod': {
          'mode': 'datetime',
          'pickupTime': '09:00',
          'returnTime': '17:00',
          'interval': 60,
          'prefill': true,
        },
        'documents': {'showTime': false, 'pageSize': 'A4', 'numbering': 'global', 'dueDays': 14},
        'store': {
          'enabled': true,
          'brandColor': '#6431DD',
          'showPrices': true,
          'availability': true,
          'couponsEnabled': true,
          'addToCart': 'cart',
        },
        'checkout': {'paymentMode': 'none', 'termsRequired': false, 'termsLabel': 'I accept the Terms and conditions'},
        'fulfillment': {'defaultMethod': 'pickup'},
        'seo': {'title': companyName, 'description': ''},
        'security': {'emailConfirmNewDevices': true},
      },
    });
    // Counters behind the plan limits (the owner is the first member).
    batch.set(_fs.collection('usage').doc(ws.id), {'products': 0, 'members': 1, 'updatedAt': now});
    batch.set(ws.collection(C.members).doc(u.uid), {
      'uid': u.uid,
      'name': displayName,
      'email': u.email ?? '',
      'role': 'owner',
      'active': true,
      'joinedAt': now,
      'createdAt': now,
    });
    batch.set(ws.collection(C.collections).doc('all-products'), {
      'name': 'All products',
      'isSystem': true,
      'showInStore': true,
      'slug': 'all',
      'createdAt': now,
    });
    batch.set(ws.collection(C.locations).doc('main'), {
      'name': 'Main location',
      'address': country,
      'pickup': true,
      'delivery': false,
      'showInStore': true,
      'isDefault': true,
      'createdAt': now,
    });
    final templates = [
      ['Order confirmation', 'orders', 'Your order #{{order.number}} is confirmed'],
      ['Order cancellation', 'orders', 'Your order #{{order.number}} has been cancelled'],
      ['Send quote', 'quotes', 'Quote #{{document.number}} from {{company.name}}'],
      ['Send contract', 'contracts', 'Contract #{{document.number}} from {{company.name}}'],
      ['Send invoice', 'invoices', 'Invoice #{{document.number}} from {{company.name}}'],
      ['Invoice approaching due date', 'invoices', 'Reminder: invoice #{{document.number}} is due soon'],
      ['Invoice overdue', 'invoices', 'Invoice #{{document.number}} is overdue'],
    ];
    for (final t in templates) {
      batch.set(ws.collection(C.emailTemplates).doc(), {
        'name': t[0],
        'kind': 'manual',
        'context': t[1],
        'subject': t[2],
        'body': 'Hi {{customer.name}},\n\nPlease find the details below.\n\nKind regards,\n{{company.name}}',
        'enabled': true,
        'createdAt': now,
      });
    }
    batch.set(_fs.collection(C.publicStores).doc(slug), {
      'workspaceId': ws.id,
      'name': companyName,
      'enabled': true,
      'brandColor': '#6431DD',
      'currency': currency,
      'symbol': currencySymbol,
      'position': 'before',
      'showPrices': true,
      'seoTitle': companyName,
      'seoDescription': '',
      'email': u.email ?? '',
      'createdAt': now,
    });
    batch.set(_fs.collection(C.users).doc(u.uid), {'workspaceId': ws.id, 'name': displayName, 'email': u.email}, SetOptions(merge: true));
    await batch.commit();
  }

  /// Accepts the pending invite for the signed-in user. Needs a verified e-mail address.
  Future<void> acceptInvite() async {
    final inv = pendingInvite;
    final u = user;
    if (inv == null || u == null) return;
    if (!emailVerified) throw Exception('Verify your email address before you accept the invitation.');
    final wid = inv.s('workspaceId');
    final batch = _fs.batch();
    batch.set(_fs.collection(C.workspaces).doc(wid).collection(C.members).doc(u.uid), {
      'uid': u.uid,
      'name': displayName,
      'email': u.email ?? '',
      'role': inv.s('role', 'member'),
      'active': true,
      'joinedAt': FieldValue.serverTimestamp(),
      'createdAt': FieldValue.serverTimestamp(),
    });
    // Takes a seat on the workspace's plan (the rules refuse it when the team is full).
    batch.update(_fs.collection('usage').doc(wid), {
      'members': FieldValue.increment(1),
      'op': {'col': C.members, 'id': u.uid, 'delta': 1},
      'updatedAt': FieldValue.serverTimestamp(),
    });
    batch.set(_fs.collection(C.users).doc(u.uid), {'workspaceId': wid}, SetOptions(merge: true));
    try {
      await batch.commit();
    } on FirebaseException catch (e) {
      if (e.code == 'permission-denied' || e.code == 'not-found') {
        throw Exception('This workspace has no free seat on its plan, or its plan has ended. Ask the person who invited you to upgrade the plan.');
      }
      rethrow;
    }
    await _fs.collection(C.invites).doc(u.email!.toLowerCase()).delete();
    pendingInvite = null;
  }

  @override
  void dispose() {
    _authSub?.cancel();
    _profileSub?.cancel();
    _wsSub?.cancel();
    _memberSub?.cancel();
    _billingSub?.cancel();
    _usageSub?.cancel();
    super.dispose();
  }
}
