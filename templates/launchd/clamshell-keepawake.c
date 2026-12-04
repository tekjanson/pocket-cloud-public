#include <stdio.h>
#include <stdlib.h>
#include <stdbool.h>
#include <unistd.h>
#include <signal.h>
#include <IOKit/IOKitLib.h>
#include <IOKit/pwr_mgt/IOPMLib.h>
#include <IOKit/pwr_mgt/IOPMLibDefs.h>

static io_connect_t g_conn = 0;
static IOPMAssertionID g_systemAssertion = kIOPMNullAssertionID;
static IOPMAssertionID g_idleAssertion = kIOPMNullAssertionID;

static void cleanup(int sig) {
    if (g_conn) {
        uint32_t num_outputs = 0;
        uint64_t input[1] = { 0 };
        IOConnectCallScalarMethod(g_conn, kPMSetClamshellSleepState, input, 1, NULL, &num_outputs);
        IOServiceClose(g_conn);
        g_conn = 0;
    }
    if (g_systemAssertion != kIOPMNullAssertionID) {
        IOPMAssertionRelease(g_systemAssertion);
        g_systemAssertion = kIOPMNullAssertionID;
    }
    if (g_idleAssertion != kIOPMNullAssertionID) {
        IOPMAssertionRelease(g_idleAssertion);
        g_idleAssertion = kIOPMNullAssertionID;
    }
    exit(0);
}

int main(int argc, char **argv) {
    signal(SIGTERM, cleanup);
    signal(SIGINT, cleanup);
    signal(SIGHUP, cleanup);

    mach_port_t masterPort;
    IOReturn kr = IOMasterPort(MACH_PORT_NULL, &masterPort);
    if (kr == kIOReturnSuccess) {
        io_service_t root_domain = IOServiceGetMatchingService(masterPort, IOServiceMatching("IOPMrootDomain"));
        if (root_domain) {
            kr = IOServiceOpen(root_domain, mach_task_self(), 0, &g_conn);
            if (kr == kIOReturnSuccess) {
                uint32_t num_outputs = 0;
                uint64_t input[1] = { 1 };
                kr = IOConnectCallScalarMethod(g_conn, kPMSetClamshellSleepState, input, 1, NULL, &num_outputs);
                if (kr == kIOReturnSuccess) {
                    printf("Clamshell sleep successfully disabled (kPMSetClamshellSleepState=1)\n");
                } else {
                    fprintf(stderr, "WARN: IOConnectCallScalarMethod failed: 0x%x\n", kr);
                }
            } else {
                fprintf(stderr, "WARN: IOServiceOpen failed: 0x%x\n", kr);
            }
        }
    }

    CFStringRef reason = CFSTR("PocketCloud Clamshell KeepAwake");
    kr = IOPMAssertionCreateWithName(kIOPMAssertionTypePreventSystemSleep,
                                     kIOPMAssertionLevelOn,
                                     reason,
                                     &g_systemAssertion);
    if (kr != kIOReturnSuccess) {
        fprintf(stderr, "WARN: IOPMAssertionCreateWithName(PreventSystemSleep) failed: 0x%x\n", kr);
    }
    kr = IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep,
                                     kIOPMAssertionLevelOn,
                                     reason,
                                     &g_idleAssertion);
    if (kr != kIOReturnSuccess) {
        fprintf(stderr, "WARN: IOPMAssertionCreateWithName(PreventUserIdleSystemSleep) failed: 0x%x\n", kr);
    }

    printf("PocketCloud Clamshell KeepAwake running (PreventSystemSleep=%u PreventUserIdleSystemSleep=%u)\n",
           (unsigned int)g_systemAssertion, (unsigned int)g_idleAssertion);
    fflush(stdout);
    fflush(stderr);

    while (1) {
        sleep(60);
        if (g_conn) {
            uint32_t num_outputs = 0;
            uint64_t input[1] = { 1 };
            IOConnectCallScalarMethod(g_conn, kPMSetClamshellSleepState, input, 1, NULL, &num_outputs);
        }
    }
    return 0;
}
