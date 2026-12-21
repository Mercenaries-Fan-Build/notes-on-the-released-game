// Script: clear the defined data that covers each address listed in <startsPath>, as a postScript on a saved
// program opened writable (the headless run saves the program). For code that analysis typed as data: a
// pointer it defined over bytes that are a function's first instructions, so CreateFunctions.java fails the
// start with "no instruction at the start after disassembly: data pointer at ...". Run it before
// CreateFunctions.java in the same headless run.
// Args: <startsPath> <outTsv>
//   startsPath  one hex VA per line (no 0x prefix).
//   outTsv      TSV written (must not exist), one row per address in list order:
//               address (0x%08x), result (cleared | nothing | failed), data_type, data_start (0x%08x),
//               data_size (- when there is no data), detail (why an address failed; - otherwise).
// Only a pointer or an undefined type is cleared: analysis defines those from an operand that looks like
// an address. Any other data type fails the address and is left as it is. An address no defined data
// covers is `nothing`, which is no failure. The script writes every row, then stops when any address
// failed or a line is not a hex VA. Run on a program opened -readOnly, it is a dry run: the rows say what
// would happen and nothing is saved. The last line printed is
// "ClearDefinedDataAt: <n> addresses, cleared <c>, nothing to clear <z>".
// @category Mercs2
import ghidra.app.script.GhidraScript;
import ghidra.program.model.address.Address;
import ghidra.program.model.data.Undefined;
import ghidra.program.model.listing.Data;
import java.io.File;
import java.io.PrintWriter;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.List;

public class ClearDefinedDataAt extends GhidraScript {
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
        int n = 0, cleared = 0, nothing = 0, failed = 0;
        try (PrintWriter w = new PrintWriter(out, "UTF-8")) {
            w.println("address\tresult\tdata_type\tdata_start\tdata_size\tdetail");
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
                Data d = currentProgram.getListing().getDefinedDataContaining(a);
                if (d == null) {
                    nothing++;
                    w.println(String.format("0x%08x\tnothing\t-\t-\t-\t-", va));
                    continue;
                }
                String type = d.getDataType().getName();
                String start = String.format("0x%08x", d.getMinAddress().getOffset());
                if (!d.isPointer() && !Undefined.isUndefined(d.getDataType())) {
                    failed++;
                    w.println(String.format("0x%08x\tfailed\t%s\t%s\t%d\tnot a pointer or an undefined type", va, type,
                        start, d.getLength()));
                    continue;
                }
                int length = d.getLength();
                clearListing(d.getMinAddress(), d.getMaxAddress());
                if (currentProgram.getListing().getDefinedDataContaining(a) != null) {
                    failed++;
                    w.println(String.format("0x%08x\tfailed\t%s\t%s\t%d\tGhidra cleared nothing", va, type, start, length));
                    continue;
                }
                cleared++;
                w.println(String.format("0x%08x\tcleared\t%s\t%s\t%d\t-", va, type, start, length));
            }
            if (w.checkError()) throw new IllegalStateException("writing " + out + " failed");
        }
        println("ClearDefinedDataAt: " + n + " addresses, cleared " + cleared + ", nothing to clear " + nothing);
        if (failed > 0) {
            throw new IllegalStateException(failed + " of " + n + " addresses failed; see " + out);
        }
    }
}
