#import <CommonCrypto/CommonDigest.h>
#import <Foundation/Foundation.h>
#import <Security/Security.h>

typedef struct CF_BRIDGED_TYPE(id) __SecCodeSigner *SecCodeSignerRef;
extern const CFStringRef kSecCodeSignerIdentity;
extern const CFStringRef kSecCodeSignerRequirements;
extern OSStatus SecCodeSignerCreate(CFDictionaryRef parameters, SecCSFlags flags, SecCodeSignerRef *signer);
extern OSStatus SecCodeSignerAddSignatureWithErrors(SecCodeSignerRef signer, SecStaticCodeRef code, SecCSFlags flags, CFErrorRef *errors);

static void PrintError(NSString *message) {
  NSData *data = [[message stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding];
  [[NSFileHandle fileHandleWithStandardError] writeData:data];
}

static void PrintJSON(NSDictionary *object) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:object options:0 error:nil];
  if (!data) return;
  NSMutableData *line = [data mutableCopy];
  [line appendBytes:"\n" length:1];
  [[NSFileHandle fileHandleWithStandardOutput] writeData:line];
}

static NSString *HexDigest(NSData *data, BOOL sha256) {
  if (!data.length) return nil;
  if (sha256) {
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    NSMutableString *hex = [NSMutableString stringWithCapacity:CC_SHA256_DIGEST_LENGTH * 2];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) [hex appendFormat:@"%02X", digest[i]];
    return hex;
  }
  unsigned char digest[CC_SHA1_DIGEST_LENGTH];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  CC_SHA1(data.bytes, (CC_LONG)data.length, digest);
#pragma clang diagnostic pop
  NSMutableString *hex = [NSMutableString stringWithCapacity:CC_SHA1_DIGEST_LENGTH * 2];
  for (int i = 0; i < CC_SHA1_DIGEST_LENGTH; i++) [hex appendFormat:@"%02X", digest[i]];
  return hex;
}

static BOOL IsHexOfLength(NSString *value, NSUInteger length) {
  if (value.length != length) return NO;
  NSCharacterSet *hex = [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdefABCDEF"];
  return [value rangeOfCharacterFromSet:hex.invertedSet].location == NSNotFound;
}

static BOOL IsValidBundleID(NSString *value) {
  if (!value.length) return NO;
  NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:@"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-"];
  return [value rangeOfCharacterFromSet:allowed.invertedSet].location == NSNotFound;
}

static NSDate *ValidityDate(NSDictionary *values, CFStringRef oid) {
  NSDictionary *entry = values[(__bridge id)oid];
  if (![entry isKindOfClass:NSDictionary.class]) return nil;
  id raw = entry[(__bridge id)kSecPropertyKeyValue];
  if ([raw isKindOfClass:NSDate.class]) return raw;
  if ([raw isKindOfClass:NSNumber.class]) {
    return [NSDate dateWithTimeIntervalSinceReferenceDate:[raw doubleValue]];
  }
  return nil;
}

static BOOL CheckCertValidity(SecCertificateRef cert, NSString **errorOut) {
  NSArray *keys = @[(__bridge id)kSecOIDX509V1ValidityNotBefore, (__bridge id)kSecOIDX509V1ValidityNotAfter];
  CFErrorRef err = NULL;
  NSDictionary *values = CFBridgingRelease(SecCertificateCopyValues(cert, (__bridge CFArrayRef)keys, &err));
  if (err || !values) {
    NSString *desc = err ? [(__bridge NSError *)err localizedDescription] : @"missing validity fields";
    if (err) CFRelease(err);
    *errorOut = [NSString stringWithFormat:@"无法读取证书有效期：%@", desc];
    return NO;
  }
  NSDate *notBefore = ValidityDate(values, kSecOIDX509V1ValidityNotBefore);
  NSDate *notAfter = ValidityDate(values, kSecOIDX509V1ValidityNotAfter);
  if (!notBefore || !notAfter) {
    *errorOut = @"证书缺少有效期字段";
    return NO;
  }
  NSDate *now = [NSDate date];
  if ([now compare:notBefore] == NSOrderedAscending) {
    *errorOut = [NSString stringWithFormat:@"签名证书尚未生效（notBefore=%@）", notBefore];
    return NO;
  }
  if ([now compare:notAfter] != NSOrderedAscending) {
    *errorOut = [NSString stringWithFormat:@"签名证书已过期（notAfter=%@）", notAfter];
    return NO;
  }
  return YES;
}

static BOOL SignTarget(SecCodeSignerRef signer, NSString *targetPath, NSString **errorOut) {
  SecStaticCodeRef code = NULL;
  NSURL *url = [NSURL fileURLWithPath:targetPath];
  OSStatus st = SecStaticCodeCreateWithPath((__bridge CFURLRef)url, kSecCSDefaultFlags, &code);
  if (st != errSecSuccess || !code) {
    *errorOut = [NSString stringWithFormat:@"SecStaticCodeCreateWithPath 失败（%d）：%@", (int)st, targetPath];
    return NO;
  }
  CFErrorRef err = NULL;
  st = SecCodeSignerAddSignatureWithErrors(signer, code, kSecCSDefaultFlags, &err);
  CFRelease(code);
  if (st != errSecSuccess) {
    NSString *detail = err ? [(__bridge NSError *)err description] : @"";
    if (err) CFRelease(err);
    *errorOut = [NSString stringWithFormat:@"签名失败（OSStatus %d）：%@ %@", (int)st, targetPath, detail];
    return NO;
  }
  if (err) CFRelease(err);
  return YES;
}

int main(void) {
  @autoreleasepool {
    NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
    NSError *jsonError = nil;
    id parsed = [NSJSONSerialization JSONObjectWithData:input options:0 error:&jsonError];
    if (jsonError || ![parsed isKindOfClass:NSDictionary.class]) {
      PrintError(@"签名辅助工具输入 JSON 无效");
      return 2;
    }
    NSDictionary *req = parsed;
    NSString *keychainPath = req[@"keychain"];
    NSString *password = [req[@"password"] isKindOfClass:NSString.class] ? req[@"password"] : nil;
    NSString *wantSha1 = [req[@"sha1"] isKindOfClass:NSString.class] ? [req[@"sha1"] uppercaseString] : nil;
    NSString *wantSha256 = [req[@"sha256"] isKindOfClass:NSString.class] ? [req[@"sha256"] uppercaseString] : nil;
    NSString *identityName = [req[@"identity"] isKindOfClass:NSString.class] ? req[@"identity"] : nil;
    NSString *bundleId = req[@"bundleId"];
    NSArray *targets = req[@"targets"];

    if (![keychainPath isKindOfClass:NSString.class] || !keychainPath.length ||
        ![bundleId isKindOfClass:NSString.class] || !IsValidBundleID(bundleId) ||
        ![targets isKindOfClass:NSArray.class] || !targets.count) {
      PrintError(@"签名辅助工具参数不完整或 bundleId 非法");
      return 2;
    }
    if (wantSha1.length && !IsHexOfLength(wantSha1, 40)) {
      PrintError(@"sha1 必须是 40 位十六进制字符串");
      return 2;
    }
    if (wantSha256.length && !IsHexOfLength(wantSha256, 64)) {
      PrintError(@"sha256 必须是 64 位十六进制字符串");
      return 2;
    }
    if (!wantSha1.length && !identityName.length) {
      PrintError(@"必须提供 sha1 或 identity");
      return 2;
    }

    SecKeychainRef kc = NULL;
    BOOL unlocked = NO;
    int exitCode = 1;
    SecCodeSignerRef nestedSigner = NULL;
    SecCodeSignerRef rootSigner = NULL;

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    SecKeychainSetUserInteractionAllowed(false);
    OSStatus st = SecKeychainOpen(keychainPath.fileSystemRepresentation, &kc);
#pragma clang diagnostic pop
    if (st != errSecSuccess || !kc) {
      PrintError([NSString stringWithFormat:@"无法打开钥匙串（OSStatus %d）：%@", (int)st, keychainPath]);
      return 1;
    }

    @try {
      if (password.length > 0) {
        NSData *pwBytes = [password dataUsingEncoding:NSUTF8StringEncoding];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        st = SecKeychainUnlock(kc, (UInt32)pwBytes.length, pwBytes.bytes, true);
#pragma clang diagnostic pop
        if (st != errSecSuccess) {
          PrintError([NSString stringWithFormat:@"无法解锁钥匙串（OSStatus %d）", (int)st]);
          return 1;
        }
        unlocked = YES;
      }

      NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassIdentity,
        (__bridge id)kSecMatchSearchList: @[(__bridge id)kc],
        (__bridge id)kSecReturnRef: @YES,
        (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitAll,
      };
      CFTypeRef found = NULL;
      st = SecItemCopyMatching((__bridge CFDictionaryRef)query, &found);
      if (st != errSecSuccess || !found) {
        PrintError([NSString stringWithFormat:@"钥匙串中未找到签名身份（OSStatus %d）", (int)st]);
        return 1;
      }
      NSArray *items = CFBridgingRelease(found);

      NSMutableArray<NSDictionary *> *matches = [NSMutableArray array];
      BOOL identityIsSha1 = !wantSha1.length && IsHexOfLength(identityName, 40);
      NSString *targetSha1 = wantSha1.length ? wantSha1 : (identityIsSha1 ? identityName.uppercaseString : nil);

      for (id item in items) {
        SecIdentityRef idRef = (__bridge SecIdentityRef)item;
        SecCertificateRef cert = NULL;
        if (SecIdentityCopyCertificate(idRef, &cert) != errSecSuccess || !cert) continue;
        NSData *der = CFBridgingRelease(SecCertificateCopyData(cert));
        NSString *sha1 = HexDigest(der, NO);
        NSString *sha256 = HexDigest(der, YES);
        CFStringRef cnRef = NULL;
        SecCertificateCopyCommonName(cert, &cnRef);
        NSString *commonName = cnRef ? CFBridgingRelease(cnRef) : @"";
        CFRelease(cert);

        BOOL hit = NO;
        if (targetSha1.length) {
          hit = [sha1 isEqualToString:targetSha1];
          if (hit && wantSha256.length) hit = [sha256 isEqualToString:wantSha256];
        } else {
          hit = [commonName isEqualToString:identityName];
        }
        if (hit) {
          [matches addObject:@{
            @"identity": item,
            @"sha1": sha1 ?: @"",
            @"sha256": sha256 ?: @"",
            @"commonName": commonName ?: @"",
          }];
        }
      }

      if (matches.count == 0) {
        PrintError(@"钥匙串中未找到匹配指纹或名称的签名身份");
        return 1;
      }
      if (matches.count > 1) {
        PrintError([NSString stringWithFormat:@"钥匙串中存在 %lu 个匹配的签名身份，拒绝歧义签名", (unsigned long)matches.count]);
        return 1;
      }

      NSDictionary *chosenInfo = matches.firstObject;
      SecIdentityRef chosen = (__bridge SecIdentityRef)chosenInfo[@"identity"];
      NSString *chosenSha1 = chosenInfo[@"sha1"];
      NSString *chosenSha256 = chosenInfo[@"sha256"];
      NSString *chosenCN = chosenInfo[@"commonName"];

      SecCertificateRef chosenCert = NULL;
      if (SecIdentityCopyCertificate(chosen, &chosenCert) != errSecSuccess || !chosenCert) {
        PrintError(@"无法读取已选签名身份的证书");
        return 1;
      }
      NSString *validityErr = nil;
      BOOL valid = CheckCertValidity(chosenCert, &validityErr);
      CFRelease(chosenCert);
      if (!valid) {
        PrintError(validityErr ?: @"签名证书不在有效期内");
        return 1;
      }

      NSString *drText = [NSString stringWithFormat:@"designated => identifier \"%@\" and certificate leaf = H\"%@\"",
                          bundleId, chosenSha1.lowercaseString];
      NSDictionary *nestedParams = @{ (__bridge id)kSecCodeSignerIdentity: (__bridge id)chosen };
      NSDictionary *rootParams = @{
        (__bridge id)kSecCodeSignerIdentity: (__bridge id)chosen,
        (__bridge id)kSecCodeSignerRequirements: drText,
      };

      st = SecCodeSignerCreate((__bridge CFDictionaryRef)nestedParams, kSecCSDefaultFlags, &nestedSigner);
      if (st != errSecSuccess || !nestedSigner) {
        PrintError([NSString stringWithFormat:@"SecCodeSignerCreate（nested）失败（OSStatus %d）", (int)st]);
        return 1;
      }
      st = SecCodeSignerCreate((__bridge CFDictionaryRef)rootParams, kSecCSDefaultFlags, &rootSigner);
      if (st != errSecSuccess || !rootSigner) {
        PrintError([NSString stringWithFormat:@"SecCodeSignerCreate（root）失败（OSStatus %d）", (int)st]);
        return 1;
      }

      NSUInteger signedCount = 0;
      for (id entry in targets) {
        if (![entry isKindOfClass:NSDictionary.class]) {
          PrintError(@"签名目标列表格式无效");
          return 1;
        }
        NSString *path = entry[@"path"];
        BOOL isBundleRoot = [entry[@"isBundleRoot"] isKindOfClass:NSNumber.class] && [entry[@"isBundleRoot"] boolValue];
        if (![path isKindOfClass:NSString.class] || !path.length) {
          PrintError(@"签名目标路径无效");
          return 1;
        }
        NSString *signErr = nil;
        if (!SignTarget(isBundleRoot ? rootSigner : nestedSigner, path, &signErr)) {
          PrintError(signErr ?: @"签名失败");
          return 1;
        }
        signedCount += 1;
      }

      PrintJSON(@{
        @"ok": @YES,
        @"sha1": chosenSha1,
        @"sha256": chosenSha256,
        @"commonName": chosenCN,
        @"signed": @(signedCount),
      });
      exitCode = 0;
    } @finally {
      if (nestedSigner) CFRelease(nestedSigner);
      if (rootSigner) CFRelease(rootSigner);
      if (unlocked) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        SecKeychainLock(kc);
#pragma clang diagnostic pop
      }
      CFRelease(kc);
    }

    return exitCode;
  }
}
