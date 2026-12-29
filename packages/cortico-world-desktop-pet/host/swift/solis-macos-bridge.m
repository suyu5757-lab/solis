#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <pthread.h>
#import <unistd.h>

static NSArray<NSString *> *privateAppKeywords(void) {
    static NSArray<NSString *> *kw = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        kw = @[@"wechat", @"微信", @"1password", @"keychain", @"passwords",
               @"bitwarden", @"keepass", @"signal", @"telegram"];
    });
    return kw;
}

static BOOL isPrivateApp(NSString *name, NSString *bundleId) {
    NSString *hay = [[NSString stringWithFormat:@"%@ %@", name ?: @"", bundleId ?: @""] lowercaseString];
    for (NSString *k in privateAppKeywords()) {
        if ([hay containsString:k]) return YES;
    }
    return NO;
}

static pthread_mutex_t gStdoutLock = PTHREAD_MUTEX_INITIALIZER;
static void emitJSON(NSDictionary *obj) {
    if (![NSJSONSerialization isValidJSONObject:obj]) return;
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
    if (!data) return;
    NSMutableData *line = [data mutableCopy];
    [line appendBytes:"\n" length:1];
    pthread_mutex_lock(&gStdoutLock);
    [[NSFileHandle fileHandleWithStandardOutput] writeData:line];
    pthread_mutex_unlock(&gStdoutLock);
}

static CFTypeRef axCopy(AXUIElementRef el, CFStringRef attr) {
    CFTypeRef val = NULL;
    if (AXUIElementCopyAttributeValue(el, attr, &val) == kAXErrorSuccess) return val;
    return NULL;
}

static BOOL axPoint(AXUIElementRef el, CGPoint *outPt) {
    CFTypeRef ref = axCopy(el, kAXPositionAttribute);
    if (!ref) return NO;
    BOOL ok = (CFGetTypeID(ref) == AXValueGetTypeID()) && AXValueGetValue((AXValueRef)ref, kAXValueCGPointType, outPt);
    CFRelease(ref);
    return ok;
}

static BOOL axSize(AXUIElementRef el, CGSize *outSz) {
    CFTypeRef ref = axCopy(el, kAXSizeAttribute);
    if (!ref) return NO;
    BOOL ok = (CFGetTypeID(ref) == AXValueGetTypeID()) && AXValueGetValue((AXValueRef)ref, kAXValueCGSizeType, outSz);
    CFRelease(ref);
    return ok;
}

static NSString *axString(AXUIElementRef el, CFStringRef attr) {
    CFTypeRef ref = axCopy(el, attr);
    if (!ref) return @"";
    NSString *res = @"";
    if (CFGetTypeID(ref) == CFStringGetTypeID()) {
        res = [(__bridge NSString *)ref copy];
    }
    CFRelease(ref);
    return res;
}

static NSArray *axChildren(AXUIElementRef el) {
    CFTypeRef ref = axCopy(el, kAXChildrenAttribute);
    if (!ref) return @[];
    NSArray *arr = @[];
    if (CFGetTypeID(ref) == CFArrayGetTypeID()) {
        arr = CFBridgingRelease(ref);
    } else {
        CFRelease(ref);
    }
    return arr;
}

static BOOL isFrontAppFullscreen(NSRunningApplication *app) {
    if (!app) return NO;
    AXUIElementRef axApp = AXUIElementCreateApplication(app.processIdentifier);
    if (!axApp) return NO;
    BOOL fs = NO;
    CFTypeRef winRef = axCopy(axApp, kAXFocusedWindowAttribute);
    if (winRef && CFGetTypeID(winRef) == AXUIElementGetTypeID()) {
        AXUIElementRef win = (AXUIElementRef)winRef;
        CFTypeRef fsRef = axCopy(win, CFSTR("AXFullScreen"));
        if (fsRef) {
            if (CFGetTypeID(fsRef) == CFBooleanGetTypeID() && CFBooleanGetValue((CFBooleanRef)fsRef)) fs = YES;
            CFRelease(fsRef);
        }
        if (!fs) {
            CGPoint pt = CGPointZero;
            CGSize sz = CGSizeZero;
            if (axPoint(win, &pt) && axSize(win, &sz)) {
                for (NSScreen *scr in [NSScreen screens]) {
                    NSRect f = scr.frame;
                    if (sz.width >= f.size.width - 4 && sz.height >= f.size.height - 4 && fabs(pt.x - f.origin.x) <= 4) {
                        fs = YES;
                        break;
                    }
                }
            }
        }
    }
    if (winRef) CFRelease(winRef);
    CFRelease(axApp);
    return fs;
}

static NSDictionary *readFrontAppPayload(void) {
    NSRunningApplication *app = [[NSWorkspace sharedWorkspace] frontmostApplication];
    if (!app) {
        return @{@"name": [NSNull null], @"private": @NO, @"fullscreen": @NO};
    }
    NSString *rawName = app.localizedName ?: @"";
    NSString *bundleId = app.bundleIdentifier ?: @"";
    BOOL priv = isPrivateApp(rawName, bundleId);
    BOOL fs = isFrontAppFullscreen(app);
    return @{
        @"name": (priv || rawName.length == 0) ? [NSNull null] : rawName,
        @"private": @(priv),
        @"fullscreen": @(fs)
    };
}

static NSDictionary *readDesktopMapPayload(void) {
    BOOL trusted = AXIsProcessTrusted();
    id dockObj = [NSNull null];
    NSMutableArray *dockIcons = [NSMutableArray array];
    NSMutableArray *desktopIcons = [NSMutableArray array];

    NSRect mainFrame = [NSScreen mainScreen] ? [NSScreen mainScreen].frame : NSMakeRect(0, 0, 1440, 900);

    NSArray<NSRunningApplication *> *dockApps = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.dock"];
    if (dockApps.count > 0) {
        AXUIElementRef axDock = AXUIElementCreateApplication(dockApps[0].processIdentifier);
        if (axDock) {
            for (id child in axChildren(axDock)) {
                AXUIElementRef el = (__bridge AXUIElementRef)child;
                if ([axString(el, kAXRoleAttribute) isEqualToString:(__bridge NSString *)kAXListRole]) {
                    CGPoint lp = CGPointZero;
                    CGSize ls = CGSizeZero;
                    if (axPoint(el, &lp) && axSize(el, &ls) && ls.width > 0 && ls.height > 0) {
                        NSString *edge = ls.width >= ls.height ? @"bottom" : (lp.x < mainFrame.size.width * 0.5 ? @"left" : @"right");
                        dockObj = @{
                            @"x": @((NSInteger)llround(lp.x)),
                            @"y": @((NSInteger)llround(lp.y)),
                            @"w": @((NSInteger)llround(ls.width)),
                            @"h": @((NSInteger)llround(ls.height)),
                            @"edge": edge
                        };
                    }
                    NSArray *items = axChildren(el);
                    NSUInteger cap = MIN(items.count, (NSUInteger)48);
                    for (NSUInteger i = 0; i < cap; i++) {
                        AXUIElementRef it = (__bridge AXUIElementRef)items[i];
                        CGPoint p = CGPointZero;
                        CGSize s = CGSizeZero;
                        if (axPoint(it, &p) && axSize(it, &s) && s.width > 8 && s.height > 8) {
                            NSString *title = axString(it, kAXTitleAttribute);
                            [dockIcons addObject:@{
                                @"title": title,
                                @"x": @((NSInteger)llround(p.x)),
                                @"y": @((NSInteger)llround(p.y)),
                                @"w": @((NSInteger)llround(s.width)),
                                @"h": @((NSInteger)llround(s.height))
                            }];
                        }
                    }
                    break;
                }
            }
            CFRelease(axDock);
        }
    }

    NSArray<NSRunningApplication *> *finderApps = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.finder"];
    if (finderApps.count > 0) {
        AXUIElementRef axFinder = AXUIElementCreateApplication(finderApps[0].processIdentifier);
        if (axFinder) {
            for (id child in axChildren(axFinder)) {
                AXUIElementRef el = (__bridge AXUIElementRef)child;
                if ([axString(el, kAXRoleAttribute) isEqualToString:(__bridge NSString *)kAXScrollAreaRole]) {
                    NSMutableArray *candidates = [NSMutableArray array];
                    for (id topEl in axChildren(el)) {
                        AXUIElementRef tel = (__bridge AXUIElementRef)topEl;
                        if ([axString(tel, kAXRoleAttribute) isEqualToString:(__bridge NSString *)kAXGroupRole]) {
                            NSArray *sub = axChildren(tel);
                            if (sub.count > 0) [candidates addObjectsFromArray:sub];
                            else [candidates addObject:topEl];
                        } else {
                            [candidates addObject:topEl];
                        }
                    }
                    NSUInteger cap = MIN(candidates.count, (NSUInteger)64);
                    for (NSUInteger i = 0; i < cap; i++) {
                        AXUIElementRef it = (__bridge AXUIElementRef)candidates[i];
                        CGPoint ep = CGPointZero;
                        CGSize es = CGSizeZero;
                        if (axPoint(it, &ep) && axSize(it, &es) &&
                            es.width >= 24 && es.height >= 24 && es.width <= 300 && es.height <= 300) {
                            NSString *ename = axString(it, kAXTitleAttribute);
                            if (ename.length == 0) ename = axString(it, kAXDescriptionAttribute);
                            NSString *erole = axString(it, kAXRoleAttribute);
                            [desktopIcons addObject:@{
                                @"name": ename,
                                @"kind": erole,
                                @"x": @((NSInteger)llround(ep.x)),
                                @"y": @((NSInteger)llround(ep.y)),
                                @"w": @((NSInteger)llround(es.width)),
                                @"h": @((NSInteger)llround(es.height))
                            }];
                        }
                    }
                    break;
                }
            }
            CFRelease(axFinder);
        }
    }

    return @{
        @"dock": dockObj,
        @"dockIcons": dockIcons,
        @"desktopIcons": desktopIcons,
        @"frontApp": readFrontAppPayload(),
        @"trusted": @(trusted)
    };
}

static pthread_mutex_t gStateLock = PTHREAD_MUTEX_INITIALIZER;
static BOOL gTugAbort = NO;
static BOOL gTugActive = NO;
static NSTimeInterval gLastTugEnd = 0;

static void setTugAbort(BOOL v) {
    pthread_mutex_lock(&gStateLock);
    gTugAbort = v;
    pthread_mutex_unlock(&gStateLock);
}

static BOOL isTugAborted(void) {
    pthread_mutex_lock(&gStateLock);
    BOOL v = gTugAbort;
    pthread_mutex_unlock(&gStateLock);
    return v;
}

static NSDictionary *performWindowNudge(NSInteger rawDx) {
    if (!AXIsProcessTrusted()) return @{@"ok": @NO, @"reason": @"not-trusted"};
    NSRunningApplication *app = [[NSWorkspace sharedWorkspace] frontmostApplication];
    if (!app) return @{@"ok": @NO, @"reason": @"no-front-app"};
    if (isPrivateApp(app.localizedName, app.bundleIdentifier)) return @{@"ok": @NO, @"reason": @"private"};
    if (isFrontAppFullscreen(app)) return @{@"ok": @NO, @"reason": @"fullscreen"};

    NSInteger dx = MAX(-36, MIN(36, rawDx));
    AXUIElementRef axApp = AXUIElementCreateApplication(app.processIdentifier);
    if (!axApp) return @{@"ok": @NO, @"reason": @"ax-app-failed"};
    CFTypeRef winRef = axCopy(axApp, kAXFocusedWindowAttribute);
    CFRelease(axApp);
    if (!winRef || CFGetTypeID(winRef) != AXUIElementGetTypeID()) {
        if (winRef) CFRelease(winRef);
        return @{@"ok": @NO, @"reason": @"no-window"};
    }
    AXUIElementRef win = (AXUIElementRef)winRef;
    CGPoint pos = CGPointZero;
    if (!axPoint(win, &pos)) {
        CFRelease(winRef);
        return @{@"ok": @NO, @"reason": @"no-position"};
    }
    CGPoint nextPt = CGPointMake(pos.x + (CGFloat)dx, pos.y);
    AXValueRef axVal = AXValueCreate(kAXValueCGPointType, &nextPt);
    AXError err = axVal ? AXUIElementSetAttributeValue(win, kAXPositionAttribute, axVal) : kAXErrorFailure;
    if (axVal) CFRelease(axVal);
    CFRelease(winRef);
    return @{@"ok": @(err == kAXErrorSuccess), @"reason": err == kAXErrorSuccess ? @"ok" : [NSString stringWithFormat:@"ax-error-%d", (int)err]};
}

static CGPoint currentMouseLocation(void) {
    CGEventRef ev = CGEventCreate(NULL);
    CGPoint pt = ev ? CGEventGetLocation(ev) : CGPointZero;
    if (ev) CFRelease(ev);
    return pt;
}

static void startMouseTug(double targetX, double targetY, NSInteger durationMs) {
    NSTimeInterval now = [[NSDate date] timeIntervalSince1970];
    pthread_mutex_lock(&gStateLock);
    if (gTugActive) {
        pthread_mutex_unlock(&gStateLock);
        emitJSON(@{@"t": @"tugResult", @"ok": @NO, @"reason": @"busy"});
        return;
    }
    if (now - gLastTugEnd < 45.0) {
        pthread_mutex_unlock(&gStateLock);
        emitJSON(@{@"t": @"tugResult", @"ok": @NO, @"reason": @"cooldown"});
        return;
    }
    gTugActive = YES;
    gTugAbort = NO;
    pthread_mutex_unlock(&gStateLock);

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), ^{
        NSInteger maxMs = MAX(200, MIN(2200, durationMs));
        NSTimeInterval deadline = [[NSDate date] timeIntervalSince1970] + ((double)maxMs / 1000.0);
        CGPoint lastSetPos = currentMouseLocation();
        NSString *reason = @"completed";

        while ([[NSDate date] timeIntervalSince1970] < deadline) {
            if (isTugAborted()) { reason = @"aborted"; break; }
            if (CGEventSourceKeyState(kCGEventSourceStateCombinedSessionState, (CGKeyCode)53)) { reason = @"esc-abort"; break; }
            if (CGEventSourceButtonState(kCGEventSourceStateCombinedSessionState, kCGMouseButtonLeft)) { reason = @"mouse-down-abort"; break; }

            NSRunningApplication *app = [[NSWorkspace sharedWorkspace] frontmostApplication];
            if (app && (isPrivateApp(app.localizedName, app.bundleIdentifier) || isFrontAppFullscreen(app))) {
                reason = @"private-or-fullscreen";
                break;
            }

            CGPoint cur = currentMouseLocation();
            CGFloat udx = cur.x - lastSetPos.x;
            CGFloat udy = cur.y - lastSetPos.y;
            CGFloat userJump = hypot(udx, udy);
            if (userJump > 70.0) { reason = @"fast-flick-abort"; break; }

            CGFloat tdx = (CGFloat)targetX - cur.x;
            CGFloat tdy = (CGFloat)targetY - cur.y;
            CGFloat dist = hypot(tdx, tdy);
            if (dist <= 6.0) { reason = @"arrived"; break; }

            if (userJump > 45.0 && (udx * tdx + udy * tdy) < 0) {
                reason = @"counter-pull-abort";
                break;
            }

            CGFloat step = MIN(6.0, dist * 0.18);
            CGPoint nextPt = CGPointMake(cur.x + (tdx / dist) * step, cur.y + (tdy / dist) * step);
            CGWarpMouseCursorPosition(nextPt);
            lastSetPos = nextPt;
            usleep(16666);
        }

        pthread_mutex_lock(&gStateLock);
        gTugActive = NO;
        gLastTugEnd = [[NSDate date] timeIntervalSince1970];
        pthread_mutex_unlock(&gStateLock);

        BOOL ok = [reason isEqualToString:@"completed"] || [reason isEqualToString:@"arrived"];
        emitJSON(@{@"t": @"tugResult", @"ok": @(ok), @"reason": reason});
    });
}

@interface BridgeObserver : NSObject
@end
@implementation BridgeObserver
- (void)onAppActivated:(NSNotification *)note {
    (void)note;
    NSDictionary *p = readFrontAppPayload();
    emitJSON(@{
        @"t": @"frontApp",
        @"name": p[@"name"] ?: [NSNull null],
        @"private": p[@"private"] ?: @NO,
        @"fullscreen": p[@"fullscreen"] ?: @NO
    });
}
@end

static void runWatchMode(void) {
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:NSApplicationActivationPolicyProhibited];

    BridgeObserver *obs = [[BridgeObserver alloc] init];
    [[[NSWorkspace sharedWorkspace] notificationCenter] addObserver:obs
                                                           selector:@selector(onAppActivated:)
                                                               name:NSWorkspaceDidActivateApplicationNotification
                                                             object:nil];

    NSDictionary *initFront = readFrontAppPayload();
    emitJSON(@{
        @"t": @"frontApp",
        @"name": initFront[@"name"] ?: [NSNull null],
        @"private": initFront[@"private"] ?: @NO,
        @"fullscreen": initFront[@"fullscreen"] ?: @NO
    });

    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        char buf[8192];
        while (fgets(buf, sizeof(buf), stdin) != NULL) {
            @autoreleasepool {
                NSString *line = [[NSString stringWithUTF8String:buf] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
                if (line.length == 0) continue;
                NSDictionary *obj = [NSJSONSerialization JSONObjectWithData:[line dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
                if (![obj isKindOfClass:[NSDictionary class]]) continue;
                NSString *cmd = obj[@"cmd"];
                if (![cmd isKindOfClass:[NSString class]]) continue;

                if ([cmd isEqualToString:@"map"]) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        NSMutableDictionary *p = [readDesktopMapPayload() mutableCopy];
                        p[@"t"] = @"map";
                        emitJSON(p);
                    });
                } else if ([cmd isEqualToString:@"windowNudge"]) {
                    NSInteger dx = [obj[@"dx"] respondsToSelector:@selector(integerValue)] ? [obj[@"dx"] integerValue] : 20;
                    dispatch_async(dispatch_get_main_queue(), ^{
                        NSMutableDictionary *r = [performWindowNudge(dx) mutableCopy];
                        r[@"t"] = @"nudgeResult";
                        emitJSON(r);
                    });
                } else if ([cmd isEqualToString:@"mouseTug"]) {
                    double tx = [obj[@"targetX"] respondsToSelector:@selector(doubleValue)] ? [obj[@"targetX"] doubleValue] : 600.0;
                    double ty = [obj[@"targetY"] respondsToSelector:@selector(doubleValue)] ? [obj[@"targetY"] doubleValue] : 600.0;
                    NSInteger dur = [obj[@"durationMs"] respondsToSelector:@selector(integerValue)] ? [obj[@"durationMs"] integerValue] : 1600;
                    startMouseTug(tx, ty, dur);
                } else if ([cmd isEqualToString:@"abort"]) {
                    setTugAbort(YES);
                }
            }
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            [[NSApplication sharedApplication] terminate:nil];
        });
    });

    [app run];
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        BOOL watch = NO;
        for (int i = 1; i < argc; i++) {
            if (strcmp(argv[i], "--watch") == 0) watch = YES;
        }
        if (watch) {
            runWatchMode();
        } else {
            emitJSON(readDesktopMapPayload());
        }
    }
    return 0;
}
