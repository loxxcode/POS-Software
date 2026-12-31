using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Collections;
using Interop.QBFC18;

namespace LibraryPos.QuickBooksBridge
{
    internal sealed class QuickBooksExpenseTransactionResult
    {
        internal QuickBooksExpenseTransactionResult(string txnId, string txnNumber, string refNumber)
        {
            TxnId = txnId;
            TxnNumber = txnNumber;
            RefNumber = refNumber;
        }

        internal string TxnId { get; private set; }
        internal string TxnNumber { get; private set; }
        internal string RefNumber { get; private set; }
    }

    internal static class QuickBooksExpenseTransaction
    {
        private const string ApplicationName = "Library POS QuickBooks Bridge";

        internal static QuickBooksExpenseTransactionResult Execute(string sdkCountry, IDictionary values)
        {
            QBSessionManagerClass manager = null;
            IMsgSetRequest requestSet = null;
            IMsgSetResponse responseSet = null;
            IResponseList responseList = null;
            IResponse response = null;
            ICheckRet detail = null;
            bool connectionOpened = false;
            bool sessionBegun = false;

            string bankAccountListId = RequiredString(values, "bankAccountListId", 100);
            string expenseAccountListId = RequiredString(values, "expenseAccountListId", 100);
            double amount = RequiredNumber(values, "amount");
            string transactionDate = RequiredString(values, "transactionDate", 10);
            string refNumber = OptionalString(values, "refNumber", 11);
            string memo = OptionalString(values, "memo", 4095);

            if (amount <= 0 || amount > 1000000000)
            {
                throw new QuickBooksBridgeException("INVALID_EXPENSE_AMOUNT", "Expense amount must be greater than zero.", 400);
            }

            try
            {
                DateTime parsedDate;
                if (!DateTime.TryParseExact(transactionDate, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out parsedDate))
                {
                    throw new QuickBooksBridgeException("INVALID_EXPENSE_DATE", "Expense date must use YYYY-MM-DD.", 400);
                }

                manager = new QBSessionManagerClass();
                manager.OpenConnection2("", ApplicationName, ENConnectionType.ctLocalQBD);
                connectionOpened = true;
                manager.BeginSession("", ENOpenMode.omDontCare);
                sessionBegun = true;

                short majorVersion;
                short minorVersion;
                string qbxmlVersion = QuickBooksCompanyQuery.SelectSupportedQbxmlVersion(
                    manager.QBXMLVersionsForSession,
                    out majorVersion,
                    out minorVersion
                );
                if (qbxmlVersion == null)
                {
                    throw new QuickBooksBridgeException("QBXML_VERSION_UNSUPPORTED", "QuickBooks did not report a usable qbXML version.");
                }

                requestSet = manager.CreateMsgSetRequest(sdkCountry.ToUpperInvariant(), majorVersion, minorVersion);
                requestSet.Attributes.OnError = ENRqOnError.roeStop;

                ICheckAdd check = requestSet.AppendCheckAddRq();
                check.AccountRef.ListID.SetValue(bankAccountListId);
                check.TxnDate.SetValue(parsedDate);
                if (!String.IsNullOrWhiteSpace(refNumber))
                {
                    check.RefNumber.SetValue(refNumber);
                }
                if (!String.IsNullOrWhiteSpace(memo))
                {
                    check.Memo.SetValue(memo);
                }
                check.IncludeRetElementList.Add("TxnID");
                check.IncludeRetElementList.Add("TxnNumber");
                check.IncludeRetElementList.Add("RefNumber");

                IExpenseLineAddList lines = check.ExpenseLineAddList;
                IExpenseLineAdd line = lines.Append();
                line.AccountRef.ListID.SetValue(expenseAccountListId);
                line.Amount.SetValue(amount);

                responseSet = manager.DoRequests(requestSet);
                responseList = responseSet.ResponseList;
                if (responseList.Count != 1)
                {
                    throw new QuickBooksBridgeException("QUICKBOOKS_EXPENSE_RESPONSE_INVALID", "QuickBooks returned an unexpected expense response count.");
                }

                response = responseList.GetAt(0);
                if (response.StatusCode != 0)
                {
                    throw new QuickBooksBridgeException("QUICKBOOKS_EXPENSE_FAILED",
                        "QuickBooks expense transaction failed: " + Program.Sanitize(response.StatusMessage), 409);
                }

                detail = response.Detail as ICheckRet;
                if (detail == null)
                {
                    throw new QuickBooksBridgeException("QUICKBOOKS_EXPENSE_RESPONSE_INVALID", "QuickBooks returned an unexpected expense record.");
                }

                string txnId = detail.TxnID != null && detail.TxnID.IsSet() ? detail.TxnID.GetValue() : null;
                if (String.IsNullOrWhiteSpace(txnId))
                {
                    throw new QuickBooksBridgeException("QUICKBOOKS_EXPENSE_TXN_MISSING", "QuickBooks did not return a transaction identifier.");
                }

                string txnNumber = detail.TxnNumber != null && detail.TxnNumber.IsSet()
                    ? detail.TxnNumber.GetValue().ToString(CultureInfo.InvariantCulture)
                    : null;
                string returnedRef = detail.RefNumber != null && detail.RefNumber.IsSet()
                    ? detail.RefNumber.GetValue()
                    : refNumber;
                return new QuickBooksExpenseTransactionResult(txnId, txnNumber, returnedRef);
            }
            catch (QuickBooksBridgeException)
            {
                throw;
            }
            catch (COMException error)
            {
                throw new QuickBooksBridgeException("QUICKBOOKS_COM_ERROR",
                    "HRESULT 0x" + error.ErrorCode.ToString("X8") + ": " + Program.Sanitize(error.Message));
            }
            finally
            {
                if (sessionBegun) manager.EndSession();
                if (connectionOpened) manager.CloseConnection();
            }
        }

        private static string RequiredString(IDictionary values, string key, int maximumLength)
        {
            string value = OptionalString(values, key, maximumLength);
            if (String.IsNullOrWhiteSpace(value))
            {
                throw new QuickBooksBridgeException("INVALID_EXPENSE_DATA", key + " is required.", 400);
            }
            return value;
        }

        private static string OptionalString(IDictionary values, string key, int maximumLength)
        {
            if (!values.Contains(key) || values[key] == null)
            {
                return "";
            }
            string value = values[key] as string;
            if (value == null || value.Length > maximumLength)
            {
                throw new QuickBooksBridgeException("INVALID_EXPENSE_DATA", key + " must be a string within the allowed length.", 400);
            }
            return value.Trim();
        }

        private static double RequiredNumber(IDictionary values, string key)
        {
            double value;
            if (!values.Contains(key) || values[key] == null ||
                !Double.TryParse(Convert.ToString(values[key], CultureInfo.InvariantCulture),
                    NumberStyles.Float,
                    CultureInfo.InvariantCulture,
                    out value) ||
                Double.IsNaN(value) ||
                Double.IsInfinity(value))
            {
                throw new QuickBooksBridgeException("INVALID_EXPENSE_DATA", key + " must be a finite number.", 400);
            }
            return value;
        }
    }
}
