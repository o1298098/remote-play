using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using RemotePlay.Contracts.Services;
using RemotePlay.Models.Base;
using RemotePlay.Models.Context;
using RemotePlay.Models.DB.PlayStation;
using RemotePlay.Services.PsnRemote;
using RemotePlay.Utils;
using System.Security.Claims;

namespace RemotePlay.Controllers
{
    public class PsnBindRequest
    {
        /// <summary>PSN online ID</summary>
        public string Username { get; set; } = string.Empty;
        /// <summary>The console's PSN duid (64-character hex)</summary>
        public string Duid { get; set; } = string.Empty;
        /// <summary>Optional: device display name; defaults to the console name</summary>
        public string? Name { get; set; }
        public string? Platform { get; set; }
    }

    public class PsnProbeRequest
    {
        /// <summary>PSN online ID</summary>
        public string Username { get; set; } = string.Empty;
        /// <summary>The console's PSN duid (64-character hex)</summary>
        public string Duid { get; set; } = string.Empty;

        public string? Platform { get; set; }
    }

    /// <summary>
    /// PSN Remote Connect (remote streaming) API
    /// </summary>
    [ApiController]
    [Authorize]
    [Route("api/psn-remote")]
    public class PsnRemoteController : ControllerBase
    {
        private readonly IPsnRemoteService _psnRemoteService;
        private readonly IPsnRemoteProbeService _probeService;
        private readonly RPContext _rpContext;
        private readonly ILogger<PsnRemoteController> _logger;

        public PsnRemoteController(
            IPsnRemoteService psnRemoteService,
            IPsnRemoteProbeService probeService,
            RPContext rpContext,
            ILogger<PsnRemoteController> logger)
        {
            _psnRemoteService = psnRemoteService;
            _probeService = probeService;
            _rpContext = rpContext;
            _logger = logger;
        }

        /// <summary>
        /// Runs a PSN signaling probe against the specified console (create session, console joins, receive OFFER and reply).
        /// Does not perform UDP hole punching and does not start streaming; a console in standby will be woken up. Takes up to about 2 minutes.
        /// </summary>
        [HttpPost("probe")]
        public async Task<ActionResult> Probe([FromBody] PsnProbeRequest request, CancellationToken cancellationToken)
        {
            var userId = User.FindFirst(ClaimTypes.NameIdentifier)?.Value;
            if (string.IsNullOrEmpty(userId))
            {
                return Unauthorized(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = "Unauthorized",
                    ErrorCode = ErrorCode.Unauthorized
                });
            }

            if (string.IsNullOrWhiteSpace(request.Username) || string.IsNullOrWhiteSpace(request.Duid))
            {
                return BadRequest(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = "username and duid are required",
                    ErrorCode = ErrorCode.InvalidRequest
                });
            }

            try
            {
                var result = await _probeService.ProbeAsync(
                    userId, request.Username, request.Duid, request.Platform ?? "PS5", cancellationToken);
                return Ok(new ApiSuccessResponse<object>
                {
                    Success = true,
                    Data = new
                    {
                        success = result.Success,
                        duid = result.Duid,
                        steps = result.Steps.Select(s => new
                        {
                            name = s.Name,
                            success = s.Success,
                            elapsedMs = s.ElapsedMs,
                            detail = s.Detail
                        })
                    },
                    Message = result.Success ? "PSN signaling probe succeeded" : "PSN signaling probe failed"
                });
            }
            catch (PsnRemoteAuthException ex)
            {
                return Ok(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = ex.Message,
                    ErrorCode = ErrorCode.PsnLoginRequired
                });
            }
            catch (Exception ex) when (ex is ArgumentException or NotSupportedException or InvalidOperationException)
            {
                return BadRequest(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = ex.Message,
                    ErrorCode = ErrorCode.InvalidRequest
                });
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error probing PSN remote connection for {Username}", request.Username);
                return StatusCode(500, new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = ex.Message,
                    ErrorCode = ErrorCode.InternalServerError
                });
            }
        }

        /// <summary>
        /// Binds a console under the PSN account as a device of the current user (connection mode = PSN remote).
        /// PSN remote connections need neither a PIN nor prior registration: each connection registers with the console automatically using the PSN account.
        /// </summary>
        [HttpPost("bind")]
        public async Task<ActionResult> Bind([FromBody] PsnBindRequest request, CancellationToken cancellationToken)
        {
            var userId = User.FindFirst(ClaimTypes.NameIdentifier)?.Value;
            if (string.IsNullOrEmpty(userId))
            {
                return Unauthorized(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = "Unauthorized",
                    ErrorCode = ErrorCode.Unauthorized
                });
            }

            if (string.IsNullOrWhiteSpace(request.Username) || string.IsNullOrWhiteSpace(request.Duid))
            {
                return BadRequest(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = "username and duid are required",
                    ErrorCode = ErrorCode.InvalidRequest
                });
            }

            try
            {
                var platform = request.Platform ?? "PS5";
                var duid = request.Duid.Trim().ToLowerInvariant();

                // Only allow binding consoles that actually exist under this PSN account
                var psnDevices = await _psnRemoteService.ListDevicesAsync(userId, request.Username, platform, cancellationToken);
                var psnDevice = psnDevices.FirstOrDefault(d => string.Equals(d.Duid, duid, StringComparison.OrdinalIgnoreCase));
                if (psnDevice == null)
                {
                    return BadRequest(new ApiErrorResponse
                    {
                        Success = false,
                        ErrorMessage = "This console was not found under the PSN account",
                        ErrorCode = ErrorCode.InvalidRequest
                    });
                }

                var name = string.IsNullOrWhiteSpace(request.Name) ? (psnDevice.Name ?? duid) : request.Name.Trim();

                var device = await _rpContext.PSDevices
                    .FirstOrDefaultAsync(d => d.PsnDuid == duid && d.ConnectionMode == DeviceConnectionModes.Psn, cancellationToken);
                if (device == null)
                {
                    device = new Device
                    {
                        Id = new IdGenerator(0, 0).NextStringId(),
                        uuid = Guid.NewGuid(),
                        HostId = duid,
                        HostName = psnDevice.Name ?? name,
                        HostType = platform.ToUpperInvariant(),
                        ConnectionMode = DeviceConnectionModes.Psn,
                        PsnDuid = duid,
                        IsRegistered = true,
                        Status = "UNKNOWN"
                    };
                    _rpContext.PSDevices.Add(device);
                }
                else
                {
                    device.HostName = psnDevice.Name ?? device.HostName;
                    device.IsRegistered = true;
                }
                await _rpContext.SaveChangesAsync(cancellationToken);

                var userDevice = await _rpContext.UserDevices
                    .FirstOrDefaultAsync(ud => ud.UserId == userId && ud.DeviceId == device.Id, cancellationToken);
                if (userDevice == null)
                {
                    _rpContext.UserDevices.Add(new Models.DB.Auth.UserDevice
                    {
                        Id = Guid.NewGuid().ToString(),
                        UserId = userId,
                        DeviceId = device.Id,
                        DeviceName = name,
                        DeviceType = device.HostType,
                        PsnUsername = request.Username.Trim(),
                        IsActive = true,
                        CreatedAt = DateTime.UtcNow
                    });
                }
                else
                {
                    userDevice.PsnUsername = request.Username.Trim();
                    userDevice.IsActive = true;
                    userDevice.DeviceName = name;
                    userDevice.UpdatedAt = DateTime.UtcNow;
                }
                await _rpContext.SaveChangesAsync(cancellationToken);

                return Ok(new ApiSuccessResponse<object>
                {
                    Success = true,
                    Data = new
                    {
                        deviceId = device.Id,
                        hostName = name,
                        connectionMode = device.ConnectionMode
                    },
                    Message = "PSN device bound successfully"
                });
            }
            catch (PsnRemoteAuthException ex)
            {
                return Ok(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = ex.Message,
                    ErrorCode = ErrorCode.PsnLoginRequired
                });
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error binding PSN remote device for {Username}", request.Username);
                return StatusCode(500, new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = ex.Message,
                    ErrorCode = ErrorCode.InternalServerError
                });
            }
        }

        /// <summary>
        /// Lists the consoles under the PSN account that can be used for remote streaming (including duid)
        /// </summary>
        /// <param name="username">PSN online ID (the username saved at sign-in)</param>
        /// <param name="platform">Only PS5 is supported for now</param>
        [HttpGet("devices")]
        public async Task<ActionResult> ListDevices(
            [FromQuery] string username,
            [FromQuery] string platform = "PS5",
            CancellationToken cancellationToken = default)
        {
            var userId = User.FindFirst(ClaimTypes.NameIdentifier)?.Value;
            if (string.IsNullOrEmpty(userId))
            {
                return Unauthorized(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = "Unauthorized",
                    ErrorCode = ErrorCode.Unauthorized
                });
            }

            if (string.IsNullOrWhiteSpace(username))
            {
                return BadRequest(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = "username is required",
                    ErrorCode = ErrorCode.InvalidRequest
                });
            }

            try
            {
                var devices = await _psnRemoteService.ListDevicesAsync(userId, username, platform, cancellationToken);
                return Ok(new ApiSuccessResponse<object>
                {
                    Success = true,
                    Data = devices.Select(d => new
                    {
                        duid = d.Duid,
                        name = d.Name,
                        platform = d.Platform,
                        remotePlayEnabled = d.RemotePlayEnabled
                    }),
                    Message = "PSN devices retrieved successfully"
                });
            }
            catch (PsnRemoteAuthException ex)
            {
                // PSN sign-in is required again. Do not return 401: the frontend treats 401 as this system's login expiring and forces a logout,
                // so use 200 + success=false + a dedicated error code here and let the frontend guide the user to sign in to PSN again
                return Ok(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = ex.Message,
                    ErrorCode = ErrorCode.PsnLoginRequired
                });
            }
            catch (NotSupportedException ex)
            {
                return BadRequest(new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = ex.Message,
                    ErrorCode = ErrorCode.InvalidRequest
                });
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error listing PSN remote devices for {Username}", username);
                return StatusCode(500, new ApiErrorResponse
                {
                    Success = false,
                    ErrorMessage = ex.Message,
                    ErrorCode = ErrorCode.InternalServerError
                });
            }
        }
    }
}
