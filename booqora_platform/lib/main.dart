import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:cloud_functions/cloud_functions.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_storage/firebase_storage.dart';
import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter_web_plugins/url_strategy.dart';
import 'package:google_fonts/google_fonts.dart';
import 'package:provider/provider.dart';

import 'core/router.dart';
import 'core/theme.dart';
import 'data/session.dart';
import 'firebase_options.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  usePathUrlStrategy();
  // Accessibility tree on demand (also used by automated QA): append ?a11y to the URL.
  if (Uri.base.queryParameters.containsKey('a11y')) SemanticsBinding.instance.ensureSemantics();
  GoogleFonts.config.allowRuntimeFetching = true;
  if (_useEmulators) {
    await _connectEmulators();
  } else {
    await Firebase.initializeApp(options: DefaultFirebaseOptions.currentPlatform);
    FirebaseFirestore.instance.settings = const Settings(persistenceEnabled: true, cacheSizeBytes: Settings.CACHE_SIZE_UNLIMITED);
  }
  Session.instance.init();
  runApp(const BooqoraApp());
}

/// Local testing only: `flutter build web --dart-define=USE_EMULATORS=true` talks to the Firebase
/// emulators (demo project, no real data or payments). Normal builds never contain this path.
const _useEmulators = bool.fromEnvironment('USE_EMULATORS');

Future<void> _connectEmulators() async {
  await Firebase.initializeApp(options: DefaultFirebaseOptions.currentPlatform.copyWith(projectId: 'demo-booqora', storageBucket: 'demo-booqora.appspot.com'));
  await FirebaseAuth.instance.useAuthEmulator('127.0.0.1', 9099);
  FirebaseFirestore.instance.useFirestoreEmulator('127.0.0.1', 8080);
  FirebaseFirestore.instance.settings = const Settings(persistenceEnabled: false);
  FirebaseFunctions.instanceFor(region: 'asia-south1').useFunctionsEmulator('127.0.0.1', 5001);
  await FirebaseStorage.instance.useStorageEmulator('127.0.0.1', 9199);
}

class BooqoraApp extends StatefulWidget {
  const BooqoraApp({super.key});

  @override
  State<BooqoraApp> createState() => _BooqoraAppState();
}

class _BooqoraAppState extends State<BooqoraApp> {
  late final _router = buildRouter(Session.instance);

  @override
  Widget build(BuildContext context) {
    return ChangeNotifierProvider.value(
      value: Session.instance,
      child: MaterialApp.router(
        title: 'Booqora — Rental management platform',
        debugShowCheckedModeBanner: false,
        theme: AppTheme.light(),
        routerConfig: _router,
      ),
    );
  }
}
