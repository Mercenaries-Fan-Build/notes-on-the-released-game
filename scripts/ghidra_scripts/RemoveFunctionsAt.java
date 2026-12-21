// Script: remove the function at every start address listed in <startsPath>, as a postScript on a saved
// program opened writable (the headless run saves the program). For functions a start list or analysis created
// where no function starts: a gadget inside another function, a return address, padding, the rest of a function
// that a jump was taken to split.
// Args: <startsPath> <outTsv>
//   startsPath  one hex VA per line (no 0x prefix).
//   outTsv      TSV written (must not exist), one row per start in list order:
//               address (0x%08x), result (removed | failed), body_size (the removed function's address
//               count; - when failed), overrides_reset (the instructions referring to the start whose flow
//               override was set back to NONE, as 0x%08x separated by ';', or -), refit (each function
//               holding such an instruction, with its address count before and after its body was
//               recomputed, as 0x%08x:<before>-><after> separated by ';', or -), detail (why a start
//               failed; - otherwise).
// A start with no function at it fails. Analysis gives a jump to a function start the CALL_RETURN flow
// override (a tail call), which ends the jumping function's body at the jump; once the target is no
// function the override is reset and the jumping function's body recomputed (CreateFunctionCmd
// .fixupFunctionBody), so it flows through the jump again. Nothing else is analysed: run no
// AnalyzeChanges.java after it, or analysis may create the functions again. The script writes every row,
// then stops when any start failed or a line is not a hex VA. Run on a program opened -readOnly, it is a
// dry run: the rows say what would happen and nothing is saved. The last line printed is
// "RemoveFunctionsAt: <n> starts, removed <r>, overrides reset <o>, functions refit <f>".
// Ghidra's FunctionID feature ships a RemoveFunctions.java, which headless runs in place of any script of
// that name on -scriptPath.
// @category Mercs2
import ghidra.app.cmd.function.CreateFunctionCmd;
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.listing.FlowOverride;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.symbol.Reference;
import java.io.File;
import java.io.PrintWriter;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

public class RemoveFunctionsAt extends GhidraScript {
    private static final String USAGE = "<startsPath> <outTsv>";

    private String requiredArg(int index) {
        String[] args = getScriptArgs();
        if (args.length <= index) {
            throw new IllegalArgumentException("missing script argument " + (index + 1)
                + "; usage: " + getClass().getSimpleName() + ".java " + USAGE);
        }
        return args[index];
    }

    public void run() throws Exception {
        String fp = requiredArg(0);
        File out = new File(requiredArg(1));
        if (out.exists()) {
            throw new IllegalArgumentException("output already exists: " + out);
        }
        List<String> lines = Files.readAllLines(Paths.get(fp));
        int n = 0, removed = 0, resetTotal = 0, refitTotal = 0, failed = 0;
        try (PrintWriter w = new PrintWriter(out, "UTF-8")) {
            w.println("address\tresult\tbody_size\toverrides_reset\trefit\tdetail");
            for (int ln = 0; ln < lines.size(); ln++) {
                String line = lines.get(ln).trim();
                if (line.isEmpty()) continue;
                long va;
                try {
                    va = Long.parseLong(line, 16);
                } catch (NumberFormatException e) {
                    throw new IllegalArgumentException(fp + " line " + (ln + 1) + ": '" + line + "' is not a hex VA");
                }
                n++;
                Address a = toAddr(va);
                Function f = getFunctionAt(a);
                if (f == null) {
                    Function host = getFunctionContaining(a);
                    failed++;
                    w.println(String.format("0x%08x\tfailed\t-\t-\t-\t%s", va, host == null
                        ? "no function at the start"
                        : String.format("no function at the start; inside %s @0x%08x", host.getName(),
                            host.getEntryPoint().getOffset())));
                    continue;
                }
                long size = f.getBody().getNumAddresses();
                List<String> reset = new ArrayList<>();
                Set<Address> holders = new LinkedHashSet<>();
                for (Reference ref : getReferencesTo(a)) {
                    Instruction in = getInstructionAt(ref.getFromAddress());
                    if (in == null || in.getFlowOverride() == FlowOverride.NONE) continue;
                    Function holder = getFunctionContaining(in.getMinAddress());
                    in.setFlowOverride(FlowOverride.NONE);
                    reset.add(String.format("0x%08x", in.getMinAddress().getOffset()));
                    if (holder != null && !holder.getEntryPoint().equals(a)) holders.add(holder.getEntryPoint());
                }
                removeFunction(f);
                if (getFunctionAt(a) != null) {
                    failed++;
                    w.println(String.format("0x%08x\tfailed\t-\t%s\t-\tGhidra removed no function", va,
                        reset.isEmpty() ? "-" : String.join(";", reset)));
                    continue;
                }
                removed++;
                resetTotal += reset.size();
                List<String> refit = new ArrayList<>();
                for (Address h : holders) {
                    Function holder = getFunctionAt(h);
                    if (holder == null) continue;
                    long before = holder.getBody().getNumAddresses();
                    CreateFunctionCmd.fixupFunctionBody(currentProgram, holder, monitor);
                    refit.add(String.format("0x%08x:%d->%d", h.getOffset(), before, holder.getBody().getNumAddresses()));
                    refitTotal++;
                }
                w.println(String.format("0x%08x\tremoved\t%d\t%s\t%s\t-", va, size,
                    reset.isEmpty() ? "-" : String.join(";", reset), refit.isEmpty() ? "-" : String.join(";", refit)));
            }
            if (w.checkError()) throw new IllegalStateException("writing " + out + " failed");
        }
        println("RemoveFunctionsAt: " + n + " starts, removed " + removed + ", overrides reset " + resetTotal
            + ", functions refit " + refitTotal);
        if (failed > 0) {
            throw new IllegalStateException(failed + " of " + n + " starts failed; see " + out);
        }
    }
}
