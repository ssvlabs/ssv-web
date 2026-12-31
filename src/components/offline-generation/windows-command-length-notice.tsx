import { Alert, AlertDescription } from "@/components/ui/alert";
import { exceedsCmdLimit } from "@/lib/utils/keyshares";

/**
 * Says so when the Windows command is longer than Command Prompt accepts: a
 * command for many operators carries each operator's public key and passes
 * that length, and cmd.exe then cuts it or refuses it.
 *
 * TODO: this only tells the owner. A command that works on Windows for any
 * number of operators needs a follow-up (a PowerShell variant, or the
 * operators' info in a file); the command as written does not run in
 * PowerShell.
 */
export const WindowsCommandLengthNotice = ({
  command,
  os,
}: {
  command: string | null | undefined;
  os: string;
}) =>
  exceedsCmdLimit(command, os) ? (
    <Alert variant="warning">
      <AlertDescription>
        This command is longer than Windows Command Prompt accepts (8191
        characters), so it will not run there. Select Linux and run that command
        in WSL (Windows Subsystem for Linux) instead.
      </AlertDescription>
    </Alert>
  ) : null;
