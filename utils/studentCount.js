/* تعريف واحد لـ"الطالب المقيّد" في كل الأرقام المعروضة.
   كانت لوحة العميد تعدّ (طالب+ليدر، نشط، غير معلّق) والملخص المؤسسي يعدّ
   (طالب، غير محذوف) — فظهر 98 هنا و91 هناك لنفس الكلية. */
function enrolledStudentFilter(extra = {}) {
  return {
    roles: { $in: ["student", "leader"] },
    isActive: true,
    isPendingRegistration: { $ne: true },
    deletedAt: null,
    ...extra
  };
}

module.exports = { enrolledStudentFilter, ENROLLED_STUDENT_LABEL: "طالب مقيّد (نشط ومعتمد)" };
