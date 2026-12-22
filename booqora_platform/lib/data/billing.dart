import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:cloud_functions/cloud_functions.dart';
import 'package:web/web.dart' as web;

import 'payments.dart';

/// Subscription plans: what a workspace pays the platform owner. Everything is decided by the
/// `billing` and `platformBilling` Cloud Functions and enforced by the Firestore rules; this file
/// only shows the state and starts checkouts.

num _n(dynamic v, [num d = 0]) => v is num ? v : (num.tryParse('${v ?? ''}') ?? d);
int _i(dynamic v, [int d = -1]) => v is num ? v.toInt() : (int.tryParse('${v ?? ''}') ?? d);
DateTime? _d(dynamic v) => v == null ? null : DateTime.tryParse(v.toString())?.toLocal();
Map<String, dynamic> _m(dynamic v) => v is Map ? Map<String, dynamic>.from(v) : <String, dynamic>{};

class PlanLimits {
  final int members; // -1 = unlimited
  final int products;
  const PlanLimits({this.members = -1, this.products = -1});
  factory PlanLimits.of(dynamic v) {
    final m = _m(v);
    return PlanLimits(members: _i(m['members']), products: _i(m['products']));
  }
  int of(String key) => key == 'members' ? members : products;
}

class Plan {
  final String id;
  final String name;
  final String description;
  final bool active;
  final int sort;
  final num monthly;
  final num yearly;
  final PlanLimits limits;
  final bool onlineStore;
  final bool onlinePayments;
  final List<String> highlights;
  final int workspaces; // platform admin only
  const Plan({
    required this.id,
    required this.name,
    this.description = '',
    this.active = true,
    this.sort = 0,
    this.monthly = 0,
    this.yearly = 0,
    this.limits = const PlanLimits(),
    this.onlineStore = true,
    this.onlinePayments = true,
    this.highlights = const [],
    this.workspaces = 0,
  });

  bool get free => monthly == 0 && yearly == 0;
  num price(String interval) => interval == 'year' ? yearly : monthly;
  bool offers(String interval) => price(interval) > 0;

  factory Plan.of(Map m) {
    final prices = _m(m['prices']);
    final f = _m(m['features']);
    return Plan(
      id: '${m['id']}',
      name: '${m['name'] ?? ''}',
      description: '${m['description'] ?? ''}',
      active: m['active'] != false,
      sort: _i(m['sort'], 0),
      monthly: _n(prices['month']),
      yearly: _n(prices['year']),
      limits: PlanLimits.of(m['limits']),
      onlineStore: f['onlineStore'] != false,
      onlinePayments: f['onlinePayments'] != false,
      highlights: (m['highlights'] is List) ? List<String>.from((m['highlights'] as List).map((e) => '$e')) : const [],
      workspaces: _i(m['workspaces'], 0),
    );
  }

  Map<String, dynamic> toMap() => {
        if (id.isNotEmpty) 'id': id,
        'name': name,
        'description': description,
        'active': active,
        'sort': sort,
        'prices': {'month': monthly, 'year': yearly},
        'limits': {'members': limits.members, 'products': limits.products},
        'features': {'onlineStore': onlineStore, 'onlinePayments': onlinePayments},
        'highlights': highlights,
      };
}

/// A workspace's subscription (billing/{wid}).
class BillingState {
  final String status; // trialing | active | past_due | expired | complimentary
  final String? planId;
  final String planName;
  final String? interval;
  final PlanLimits limits;
  final bool onlineStore;
  final bool onlinePayments;
  final String? gateway;
  final DateTime? trialEndsAt;
  final DateTime? currentPeriodEnd;
  final bool cancelAtPeriodEnd;
  final String? pendingPlanId;
  final num amount;
  final String? currency;
  final bool hasSubscription;
  final bool awaitingPayment;
  const BillingState({
    required this.status,
    this.planId,
    this.planName = '',
    this.interval,
    this.limits = const PlanLimits(),
    this.onlineStore = true,
    this.onlinePayments = true,
    this.gateway,
    this.trialEndsAt,
    this.currentPeriodEnd,
    this.cancelAtPeriodEnd = false,
    this.pendingPlanId,
    this.amount = 0,
    this.currency,
    this.hasSubscription = false,
    this.awaitingPayment = false,
  });

  /// Same rule as firestore.rules: may the workspace write right now?
  bool get active =>
      const ['active', 'complimentary', 'past_due'].contains(status) ||
      (status == 'trialing' && trialEndsAt != null && trialEndsAt!.isAfter(DateTime.now()));
  bool get trialing => status == 'trialing';
  bool get complimentary => status == 'complimentary';
  int get trialDaysLeft => _daysUntil(trialEndsAt);

  /// Days until the paid period ends (renewal, or the end of a cancelled plan).
  int get periodDaysLeft => _daysUntil(currentPeriodEnd);

  static int _daysUntil(DateTime? d) {
    if (d == null) return 0;
    final h = d.difference(DateTime.now()).inHours;
    return h <= 0 ? 0 : (h / 24).ceil();
  }

  String get statusLabel => switch (status) {
        'trialing' => active ? 'Free trial' : 'Trial ended',
        'active' => cancelAtPeriodEnd ? 'Cancels at period end' : 'Active',
        'past_due' => 'Payment overdue',
        'expired' => 'Expired',
        'complimentary' => 'Complimentary',
        _ => status,
      };

  /// Pill tone key for [StatusPill].
  String get pill => switch (status) {
        'active' => cancelAtPeriodEnd ? 'needs_attention' : 'active',
        'complimentary' => 'active',
        'trialing' => active ? 'scheduled' : 'failed',
        'past_due' => 'needs_attention',
        _ => 'failed',
      };

  /// From the server's JSON (the `billing` callable).
  factory BillingState.fromServer(Map m) => BillingState(
        status: '${m['status'] ?? 'active'}',
        planId: m['planId']?.toString(),
        planName: '${m['planName'] ?? ''}',
        interval: m['interval']?.toString(),
        limits: PlanLimits.of(m['limits']),
        onlineStore: _m(m['features'])['onlineStore'] != false,
        onlinePayments: _m(m['features'])['onlinePayments'] != false,
        gateway: m['gateway']?.toString(),
        trialEndsAt: _d(m['trialEndsAt']),
        currentPeriodEnd: _d(m['currentPeriodEnd']),
        cancelAtPeriodEnd: m['cancelAtPeriodEnd'] == true,
        pendingPlanId: m['pendingPlanId']?.toString(),
        amount: _n(m['amount']),
        currency: m['currency']?.toString(),
        hasSubscription: m['hasSubscription'] == true,
        awaitingPayment: m['awaitingPayment'] == true,
      );

  /// From the live Firestore document (Timestamps).
  factory BillingState.fromDoc(Map<String, dynamic> m, DateTime? Function(dynamic) date) => BillingState(
        status: '${m['status'] ?? 'active'}',
        planId: m['planId']?.toString(),
        planName: '${m['planName'] ?? ''}',
        interval: m['interval']?.toString(),
        limits: PlanLimits.of(m['limits']),
        onlineStore: _m(m['features'])['onlineStore'] != false,
        onlinePayments: _m(m['features'])['onlinePayments'] != false,
        gateway: m['gateway']?.toString(),
        trialEndsAt: date(m['trialEndsAt']),
        currentPeriodEnd: date(m['currentPeriodEnd']),
        cancelAtPeriodEnd: m['cancelAtPeriodEnd'] == true,
        pendingPlanId: m['pendingPlanId']?.toString(),
        amount: _n(m['amount']),
        currency: m['currency']?.toString(),
        hasSubscription: (m['subscriptionId'] ?? '').toString().isNotEmpty,
        awaitingPayment: (m['pendingSubscriptionId'] ?? '').toString().isNotEmpty,
      );
}

class BillingConfig {
  final bool enabled;
  final bool ready;
  final String gateway;
  final String gatewayName;
  final String currency;
  final int trialDays;
  final String mode;
  final String companyName;
  const BillingConfig({
    this.enabled = false,
    this.ready = false,
    this.gateway = 'stripe',
    this.gatewayName = 'Stripe',
    this.currency = 'INR',
    this.trialDays = 0,
    this.mode = 'test',
    this.companyName = 'Booqora',
  });
  factory BillingConfig.of(Map m) => BillingConfig(
        enabled: m['enabled'] == true,
        ready: m['ready'] == true,
        gateway: '${m['gateway'] ?? 'stripe'}',
        gatewayName: '${m['gatewayName'] ?? ''}',
        currency: '${m['currency'] ?? 'INR'}',
        trialDays: _i(m['trialDays'], 0),
        mode: '${m['mode'] ?? 'test'}',
        companyName: '${m['companyName'] ?? 'Booqora'}',
      );
}

class Invoice {
  final String number;
  final String status;
  final num amount;
  final String currency;
  final DateTime? date;
  final String? url;
  final String mode;
  const Invoice(this.number, this.status, this.amount, this.currency, this.date, this.url, this.mode);
  factory Invoice.of(Map m) => Invoice('${m['number'] ?? ''}', '${m['status'] ?? ''}', _n(m['amount']), '${m['currency'] ?? ''}',
      _d(m['paidAt']) ?? _d(m['createdAt']), m['url']?.toString(), '${m['mode'] ?? 'live'}');
}

class BillingInfo {
  final BillingConfig config;
  final List<Plan> plans;
  final BillingState? billing;
  final int? usedProducts;
  final int? usedMembers;
  final List<Invoice> invoices;
  final bool canManage;
  final Map<String, dynamic> result;
  const BillingInfo(this.config, this.plans, this.billing, this.usedProducts, this.usedMembers, this.invoices, this.canManage, this.result);

  factory BillingInfo.of(Map m) {
    final u = m['usage'] is Map ? Map<String, dynamic>.from(m['usage'] as Map) : null;
    return BillingInfo(
      BillingConfig.of(_m(m['config'])),
      (m['plans'] as List? ?? []).map((p) => Plan.of(Map.from(p as Map))).toList(),
      m['billing'] is Map ? BillingState.fromServer(Map.from(m['billing'] as Map)) : null,
      u == null ? null : _i(u['products'], 0),
      u == null ? null : _i(u['members'], 0),
      (m['invoices'] as List? ?? []).map((i) => Invoice.of(Map.from(i as Map))).toList(),
      m['canManage'] == true,
      _m(m['result']),
    );
  }
}

/// Outcome of [Billing.checkout].
enum CheckoutOutcome { redirecting, activated, changed, cancelled, pending }

class Billing {
  static final _fn = FirebaseFunctions.instanceFor(region: 'asia-south1');

  static Future<Map<String, dynamic>> _call(String name, Map<String, dynamic> data) async {
    try {
      final r = await _fn.httpsCallable(name, options: HttpsCallableOptions(timeout: const Duration(seconds: 60))).call(data);
      return Map<String, dynamic>.from(r.data as Map);
    } on FirebaseFunctionsException catch (e) {
      throw Exception(e.message ?? e.code);
    }
  }

  static String get returnUrl => '${web.window.location.origin}/settings/billing';

  static Future<BillingInfo> status(String wid) async => BillingInfo.of(await _call('billing', {'workspaceId': wid}));

  static Future<BillingInfo> action(String wid, String action, [Map<String, dynamic> extra = const {}]) async =>
      BillingInfo.of(await _call('billing', {'workspaceId': wid, 'action': action, ...extra}));

  /// Confirms a finished checkout with the gateway (also works if a webhook is late).
  static Future<BillingInfo> sync(String wid, {String? checkoutSessionId, Map<String, String>? razorpay}) =>
      action(wid, 'sync', {'checkoutSessionId': ?checkoutSessionId, 'razorpay': ?razorpay});

  /// Starts paying for [planId]. Stripe redirects to its hosted page; Razorpay opens in the page.
  static Future<CheckoutOutcome> checkout(String wid, String planId, String interval) async {
    final info = await action(wid, 'checkout', {'planId': planId, 'interval': interval, 'returnUrl': returnUrl});
    final r = info.result;
    if (r['changed'] == true) return CheckoutOutcome.changed;
    if (r['gateway'] == 'stripe') {
      final url = (r['url'] ?? '').toString();
      if (url.isEmpty) throw Exception('The payment page could not be opened.');
      web.window.location.assign(url);
      return CheckoutOutcome.redirecting;
    }
    if (r['gateway'] == 'razorpay') return _razorpay(wid, r);
    throw Exception('The payment page could not be opened.');
  }

  static Future<CheckoutOutcome> _razorpay(String wid, Map<String, dynamic> r) async {
    await Payments.loadRazorpay();
    final done = Completer<CheckoutOutcome>();
    final opts = JSObject();
    opts['key'] = (r['keyId'] ?? '').toString().toJS;
    opts['subscription_id'] = (r['subscriptionId'] ?? '').toString().toJS;
    opts['name'] = (r['name'] ?? 'Booqora').toString().toJS;
    opts['description'] = (r['description'] ?? '').toString().toJS;
    final pf = JSObject();
    if ((r['email'] ?? '').toString().isNotEmpty) pf['email'] = r['email'].toString().toJS;
    opts['prefill'] = pf;
    final theme = JSObject();
    theme['color'] = '#6431DD'.toJS;
    opts['theme'] = theme;
    opts['handler'] = ((JSObject resp) {
      String f(String k) => (resp[k] as JSString?)?.toDart ?? '';
      _confirmRazorpay(wid, {
        'paymentId': f('razorpay_payment_id'),
        'subscriptionId': f('razorpay_subscription_id'),
        'signature': f('razorpay_signature'),
      }).then((o) {
        if (!done.isCompleted) done.complete(o);
      }).catchError((Object e) {
        if (!done.isCompleted) done.completeError(e);
      });
    }).toJS;
    final modal = JSObject();
    modal['ondismiss'] = (() {
      if (!done.isCompleted) done.complete(CheckoutOutcome.cancelled);
    }).toJS;
    opts['modal'] = modal;
    final ctor = globalContext['Razorpay'] as JSFunction;
    final rz = ctor.callAsConstructor<JSObject>(opts);
    rz.callMethod('on'.toJS, 'payment.failed'.toJS, ((JSObject e) {
      final err = e['error'] as JSObject?;
      final desc = (err?['description'] as JSString?)?.toDart ?? 'Payment failed';
      if (!done.isCompleted) done.completeError(Exception(desc));
    }).toJS);
    rz.callMethod('open'.toJS);
    return done.future;
  }

  /// Razorpay can take a few seconds to mark a new subscription active after the payment.
  static Future<CheckoutOutcome> _confirmRazorpay(String wid, Map<String, String> payment) async {
    for (var attempt = 0; attempt < 6; attempt++) {
      final info = await sync(wid, razorpay: payment);
      if (info.billing?.hasSubscription == true && !(info.billing?.awaitingPayment ?? false)) return CheckoutOutcome.activated;
      await Future.delayed(Duration(seconds: 2 + attempt));
    }
    return CheckoutOutcome.pending;
  }
}

/// Platform owner (super-admin) actions. The server checks the platformAdmin claim.
class PlatformBilling {
  static final _fn = FirebaseFunctions.instanceFor(region: 'asia-south1');

  static Future<Map<String, dynamic>> call(String action, [Map<String, dynamic> data = const {}]) async {
    try {
      final r = await _fn
          .httpsCallable('platformBilling', options: HttpsCallableOptions(timeout: const Duration(seconds: 120)))
          .call({'action': action, ...data});
      return Map<String, dynamic>.from(r.data as Map);
    } on FirebaseFunctionsException catch (e) {
      throw Exception(e.message ?? e.code);
    }
  }
}
