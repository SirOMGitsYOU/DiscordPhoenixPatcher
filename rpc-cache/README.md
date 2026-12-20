# RpcCacheProvider

Discord's Android RPC service still authenticates from the legacy
`FastCacheStore`/`CacheStore` SharedPreferences. The Phoenix client keeps the
same session in `wasm_secure_storage` (AES-GCM under the `wasm_storage`
AndroidKeyStore alias) and never fills the legacy cache on a fresh install, so
RPC clients get `close(1000, "Not authenticated")`

If you need to edit this, rebuild it afterwards:

```sh
javac -source 11 -target 11 -classpath "$ANDROID_HOME/platforms/android-36/android.jar" \
    -d classes RpcCacheProvider.java
"$ANDROID_HOME/build-tools/37.0.0/d8" --min-api 24 \
    --lib "$ANDROID_HOME/platforms/android-36/android.jar" \
    --output out classes/com/discord/phoenixpatcher/*.class

cp out/classes.dex ../rpc-cache/classes.dex
```
