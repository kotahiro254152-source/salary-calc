const handleOcrRead = async () => {
    if (!imageFile) return;
    setIsLoadingOcr(true);
    setOcrStatus("タイムカード画像を読み取り中...");

    const normalizeName = (raw: string) =>
      raw
        .replace(/[\s ]+/g, "")
        .replace(/(さん|氏|様)$/g, "")
        .trim()
        .toLowerCase();

    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const res = String(reader.result || "");
          resolve(res.split(",")[1] || "");
        };
        reader.onerror = reject;
        reader.readAsDataURL(imageFile);
      });

      const response = await fetch("/api/read-timecard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageBase64: base64,
          mimeType: imageFile.type || "image/jpeg",
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || "OCR処理に失敗しました");
      }

      const rawShifts = Array.isArray(data.shifts) ? data.shifts : [];
      const topLevelName =
        typeof data.staffName === "string"
          ? data.staffName
          : typeof data.employeeName === "string"
          ? data.employeeName
          : typeof data.name === "string"
          ? data.name
          : "";

      if (rawShifts.length > 0) {
        let workingStaff = [...staffList];
        const resolveStaffForRow = (rowNameRaw: string): string => {
          const candidateRaw = (rowNameRaw || topLevelName || "").trim();
          const normCandidate = normalizeName(candidateRaw);

          if (!normCandidate) {
            return ocrDefaultStaffId;
          }

          // 1. 既存スタッフ名と正規化一致・部分一致を探す
          const exactOrPartial = workingStaff.find((s) => {
            const normStaff = normalizeName(s.name);
            if (!normStaff || /^スタッフ\d+$/.test(normStaff)) return false;
            return (
              normStaff === normCandidate ||
              normStaff.includes(normCandidate) ||
              normCandidate.includes(normStaff)
            );
          });
          if (exactOrPartial) {
            return exactOrPartial.id;
          }

          // 2. 未設定枠（「スタッフ 002」など）があれば名前を反映して割り当てる
          const placeholderIdx = workingStaff.findIndex((s) =>
            /^スタッフ\s*\d+$/.test(s.name.trim())
          );
          if (placeholderIdx !== -1) {
            const updated = { ...workingStaff[placeholderIdx], name: candidateRaw };
            workingStaff[placeholderIdx] = updated;
            return updated.id;
          }

          // 3. 枠が埋まっている場合は新規スタッフを追加して割り当てる
          const nextNum = workingStaff.length + 1;
          const code = String(nextNum).padStart(3, "0");
          const newStaff: StaffProfile = {
            id: `staff-${Date.now()}-${workingStaff.length}`,
            code,
            name: candidateRaw,
            taxRate: 10.21,
            otherDeduction: 0,
          };
          workingStaff = [...workingStaff, newStaff];
          return newStaff.id;
        };

        const created: ShiftEntry[] = rawShifts.map((item: any, idx: number) => {
          const rowStaffName =
            typeof item.staffName === "string"
              ? item.staffName
              : typeof item.employeeName === "string"
              ? item.employeeName
              : typeof item.name === "string"
              ? item.name
              : "";

          const resolvedStaffId = resolveStaffForRow(rowStaffName);

          const breakStart =
            typeof item.breakStart === "string"
              ? item.breakStart
              : typeof item.break_start === "string"
              ? item.break_start
              : "";
          const breakEnd =
            typeof item.breakEnd === "string"
              ? item.breakEnd
              : typeof item.break_end === "string"
              ? item.break_end
              : "";
          const bsMin = parseTimeToMinutes(breakStart);
          const beMin = parseTimeToMinutes(breakEnd);
          let computedBreak = Number(item.breakMinutes ?? item.break_minutes ?? 0);
          if (bsMin !== null && beMin !== null) {
            const eMin = beMin < bsMin ? beMin + 24 * 60 : beMin;
            computedBreak = Math.max(0, eMin - bsMin);
          }

          return {
            id: `ocr-${Date.now()}-${idx}`,
            staffId: resolvedStaffId,
            date: String(item.date || ocrDate || todayString()),
            start: String(item.start || ""),
            end: String(item.end || ""),
            breakStart,
            breakEnd,
            breakMinutes: computedBreak,
            printedWorkTime:
              typeof item.printedWorkTime === "string"
                ? item.printedWorkTime
                : typeof item.printed_work_time === "string"
                ? item.printed_work_time
                : "",
          };
        });

        setStaffList(workingStaff);
        setShifts((prev) => [...created, ...prev]);

        const assignedNames = Array.from(
          new Set(
            created
              .map((c) => workingStaff.find((s) => s.id === c.staffId)?.name)
              .filter(Boolean)
          )
        );
        setOcrStatus(
          `${created.length}件を読み取りました（割当先: ${
            assignedNames.join("、") || "未指定"
          }）。`
        );
      } else {
        setOcrStatus("シフト行を検出できませんでした。手動で追加してください。");
      }
    } catch (err: any) {
      setOcrStatus(`エラー: ${err?.message || "読み取りに失敗しました"}`);
    } finally {
      setIsLoadingOcr(false);
    }
  };
