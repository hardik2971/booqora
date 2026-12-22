// The workspace's plan, as the server keeps it (billing/{wid} and usage/{wid}).
//
// The mobile app only shows the plan and respects its limits. Plans are chosen and paid for in
// the web app; this app has no purchase screens or links (store payment policies).
import 'package:cloud_functions/cloud_functions.dart';

Map<String, dynamic> _m(dynamic v) => v is Map ? Map<String, dynamic>.from(v) : <String, dynamic>{};
int _i(dynamic v) => v is num ? v.toInt() : -1;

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

class PlanState {
  final String status; // trialing | active | past_due | expired | complimentary
  final String planName;
  final PlanLimits limits;
  final DateTime? trialEndsAt;
  const PlanState({required this.status, this.planName = '', this.limits = const PlanLimits(), this.trialEndsAt});

  factory PlanState.fromDoc(Map<String, dynamic> m, DateTime? Function(dynamic) date) => PlanState(
        status: '${m['status'] ?? 'active'}',
        planName: '${m['planName'] ?? ''}',
        limits: PlanLimits.of(m['limits']),
        trialEndsAt: date(m['trialEndsAt']),
      );

  /// Same rule as firestore.rules: may the workspace write right now?
  bool get active =>
      const ['active', 'complimentary', 'past_due'].contains(status) ||
      (status == 'trialing' && trialEndsAt != null && trialEndsAt!.isAfter(DateTime.now()));
  bool get trialing => status == 'trialing';

  int get trialDaysLeft {
    if (trialEndsAt == null) return 0;
    final h = trialEndsAt!.difference(DateTime.now()).inHours;
    return h <= 0 ? 0 : (h / 24).ceil();
  }
}

class PlanServer {
  static final _fn = FirebaseFunctions.instanceFor(region: 'asia-south1');

  /// Asks the server for the plan status. For a workspace created before plans existed this
  /// also creates its usage counters, which the rules need before products can be added.
  static Future<void> ensure(String wid) async {
    await _fn.httpsCallable('billing').call<dynamic>({'workspaceId': wid});
  }
}
